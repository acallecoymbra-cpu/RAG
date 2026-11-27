import { parseArgs } from 'node:util';

import {
  AppError,
  BaseEnvSchema,
  ConfigError,
  externalProviders,
  ProfileSchema,
  loadEnv,
  loadProjectConfig,
} from '@qakb/core';
import { ingestProject } from '@qakb/ingest';

export interface CliIO {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Opciones de entorno de ejecución que no vienen de argv (inyectables en tests). */
export interface CliContext {
  /** Carpeta de proyectos. Por defecto, `projects` del directorio actual. */
  projectsDir?: string;
}

const defaultIO: CliIO = { out: (l) => console.log(l), err: (l) => console.error(l) };

const USAGE = [
  'Uso: qakb <comando> [opciones]',
  '',
  'Comandos disponibles:',
  '  doctor [--project <id>]   Valida el entorno y, si se indica, projects/<id>/project.yaml',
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
  };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        project: { type: 'string' },
        'dry-run': { type: 'boolean' },
        'projects-dir': { type: 'string' },
      },
      strict: true,
    }));
  } catch (error) {
    io.err(`✗ ${error instanceof Error ? error.message : String(error)}

${USAGE}`);
    return 1;
  }
  if (values.project === undefined) {
    io.err(`✗ Falta --project <id>.

${USAGE}`);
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
