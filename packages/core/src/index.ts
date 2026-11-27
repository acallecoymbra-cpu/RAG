/** Nombre del paquete. Sirve de prueba de humo. */
export const packageName = '@qakb/core' as const;

export {
  AppError,
  ConfigError,
  DimensionMismatchError,
  ErrorCode,
  InvalidArgumentError,
  ProjectNotFoundError,
} from './errors.js';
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

export * from './domain/types.js';
export { chunkId, contentHash, documentId, parseDocumentId, sha256Hex } from './domain/ids.js';
export type * from './ports/index.js';
