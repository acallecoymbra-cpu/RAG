/** Nombre del paquete. Sirve de prueba de humo. */
export const packageName = '@qakb/core' as const;

export {
  AppError,
  ConfigError,
  DimensionMismatchError,
  ErrorCode,
  ExternalServiceError,
  IndexLockedError,
  IndexModelMismatchError,
  MassDeleteBlockedError,
  IngestError,
  InvalidArgumentError,
  ProjectNotFoundError,
  RetrievalFailedError,
} from './errors.js';
export {
  BaseEnvSchema,
  ENV_VARIABLE_NAMES,
  LogLevelSchema,
  McpEnvSchema,
  ProfileSchema,
  loadEnv,
  type BaseEnv,
  type McpEnv,
  type Profile,
} from './env.js';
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
export { CHARS_PER_TOKEN, estimateTokens, textForIndexing } from './domain/tokens.js';
export {
  chunkId,
  contentHash,
  documentHash,
  documentId,
  parseDocumentId,
  sha256Hex,
} from './domain/ids.js';
export type * from './ports/index.js';

export {
  KNOWN_EMBEDDING_MODELS,
  MAX_INDEXABLE_DIMENSIONS,
  type EmbeddingModelSpec,
  type VoyageModel,
} from './config/embedding-models.js';
export {
  DEFAULT_ID_PATTERNS,
  DEFAULT_PROTECTED_PATTERNS,
  PiiKindSchema,
  ProjectConfigSchema,
  assertProjectSecrets,
  checkProjectRules,
  missingSecrets,
  requiredSecrets,
  type RequiredSecret,
  externalProviders,
  maskerProtectedPatterns,
  type ProjectConfig,
  type ProjectConfigInput,
} from './config/project.js';
export {
  MAX_LEXICAL_TERMS,
  STOPWORDS,
  STOPWORDS_VERSION,
  lexicalTerms,
  lexicalTokens,
} from './domain/lexical.js';
export {
  ID_OWN_BONUS,
  MAX_QUERY_IDS,
  REF_IDS_VERSION,
  chunkRefIds,
  createIdExtractor,
  type IdExtractor,
  type IdPattern,
} from './domain/ref-ids.js';
export {
  interpolateEnv,
  loadProjectConfig,
  type LoadProjectOptions,
  type LoadedProject,
} from './config/load-project.js';
export {
  PROJECT_JSON_SCHEMA_PATH,
  projectJsonSchema,
  projectJsonSchemaText,
} from './config/json-schema.js';
