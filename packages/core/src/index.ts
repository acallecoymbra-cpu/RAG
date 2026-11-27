/** Nombre del paquete. Sirve de prueba de humo. */
export const packageName = '@qakb/core' as const;

export { AppError, ConfigError, ErrorCode } from './errors.js';
export { BaseEnvSchema, LogLevelSchema, ProfileSchema, loadEnv, type BaseEnv } from './env.js';
export { formatIssuePath, parseOrThrow } from './validation.js';
export {
  REDACTED,
  SENSITIVE_KEYS,
  buildRedactPaths,
  createLogger,
  type CreateLoggerOptions,
  type Logger,
} from './logger.js';
