import { z } from 'zod';

import { ConfigError } from './errors.js';

/** Niveles de log admitidos (los de pino). */
export const LogLevelSchema = z.enum([
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent',
]);

/** Perfil de ejecución. `prod` endurece reglas (por ejemplo, PII obligatoria) en etapas posteriores. */
export const ProfileSchema = z.enum(['dev', 'ci', 'prod']);

/**
 * Variables de entorno base de la plataforma. Cada paquete puede extenderlo con `.extend()`
 * para sus propias variables (por ejemplo, claves de API de un adaptador).
 */
export const BaseEnvSchema = z.object({
  DATABASE_URL: z
    .string({ error: 'es obligatoria' })
    .min(1, { error: 'es obligatoria' })
    .refine((v) => /^postgres(ql)?:\/\//.test(v), {
      error: 'debe ser una URL postgres:// o postgresql://',
    }),
  LOG_LEVEL: LogLevelSchema.default('info'),
  QAKB_PROFILE: ProfileSchema.default('dev'),
});

export type BaseEnv = z.infer<typeof BaseEnvSchema>;

/**
 * Valida variables de entorno contra un esquema zod.
 *
 * Falla con un {@link ConfigError} cuyo mensaje enumera cada variable ausente o inválida.
 * El mensaje nunca incluye los valores recibidos, para no filtrar secretos.
 */
export function loadEnv<S extends z.ZodType>(
  schema: S,
  source: Readonly<Record<string, string | undefined>> = process.env,
): z.infer<S> {
  const result = schema.safeParse(source);
  if (result.success) return result.data;

  const issues = result.error.issues.map((issue) => {
    const key = issue.path.map(String).join('.') || '(raíz)';
    return `${key}: ${issue.message}`;
  });
  const message = [
    'Configuración de entorno inválida. Revisa tu .env (ver .env.example):',
    ...issues.map((i) => `  - ${i}`),
  ].join('\n');
  throw new ConfigError(message, issues);
}
