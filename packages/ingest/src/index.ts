/** Nombre del paquete. */
export const packageName = '@qakb/ingest' as const;

export { NORMALIZER_VERSION, normalizeText, type NormalizeOptions } from './normalize.js';
export {
  PII_RULES_VERSION,
  PII_TOKEN,
  RuleBasedPiiMasker,
  type RuleBasedPiiMaskerOptions,
} from './pii/rule-based-masker.js';
export { isPlausiblePhone, isValidIban, isValidLuhn, isValidSpanishId } from './pii/validators.js';
export { INJECTION_RULES, PROMPT_INJECTION_FLAG, detectPromptInjection } from './injection.js';
export {
  FileSystemConnector,
  splitFrontMatter,
  type FieldMapping,
  type FileSystemConnectorOptions,
} from './connectors/filesystem.js';
export {
  TestCodeConnector,
  extractTests,
  type ExtractedTest,
  type TestCodeConnectorOptions,
} from './connectors/test-code.js';
export {
  connectorFor,
  defaultMaskerFor,
  ingestProject,
  queryMaskerFor,
  type IngestFailure,
  type IngestOptions,
  type IngestReport,
  type IngestSummary,
} from './ingest.js';
export { indexProject, type IndexProjectOptions, type IndexReport } from './index-project.js';
