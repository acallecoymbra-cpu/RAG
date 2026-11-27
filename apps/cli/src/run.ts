import { parseArgs } from 'node:util';

import {
  AppError,
  BaseEnvSchema,
  ConfigError,
  externalProviders,
  loadEnv,
  loadProjectConfig,
} from '@qakb/core';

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
