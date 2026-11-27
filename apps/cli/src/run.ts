import { BaseEnvSchema, ConfigError, loadEnv } from '@qakb/core';

export interface CliIO {
  out: (line: string) => void;
  err: (line: string) => void;
}

const defaultIO: CliIO = { out: (l) => console.log(l), err: (l) => console.error(l) };

const USAGE =
  'Uso: qakb <comando>\n\nComandos disponibles:\n  doctor   Valida la configuración de entorno';

/** Ejecuta la CLI y devuelve el código de salida (sin llamar a process.exit, para poder testearla). */
export async function run(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  io: CliIO = defaultIO,
): Promise<number> {
  const [command] = argv;
  switch (command) {
    case 'doctor':
      return doctor(env, io);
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

function doctor(env: Readonly<Record<string, string | undefined>>, io: CliIO): number {
  try {
    const config = loadEnv(BaseEnvSchema, env);
    io.out(`✓ Entorno válido (perfil ${config.QAKB_PROFILE}, log ${config.LOG_LEVEL}).`);
    return 0;
  } catch (error) {
    if (error instanceof ConfigError) {
      io.err(`✗ ${error.message}`);
      return 1;
    }
    throw error;
  }
}
