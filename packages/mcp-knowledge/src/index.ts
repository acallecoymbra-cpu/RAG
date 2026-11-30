/** Nombre del paquete. */
export const packageName = '@qakb/mcp-knowledge' as const;

export { Semaphore, ToolAbortedError, runLimited } from './limits.js';
export {
  GetDocumentInputSchema,
  GetDocumentOutputSchema,
  ProjectSummaryInputSchema,
  ProjectSummaryOutputSchema,
  READ_ONLY,
  SERVER_INSTRUCTIONS,
  SERVER_NAME,
  SearchInputSchema,
  SearchOutputSchema,
  createKnowledgeServer,
  toCallToolResult,
  type ServerInfo,
} from './server.js';
export {
  KnowledgeService,
  MAX_DOCUMENT_CHUNKS,
  PROJECT_UNAVAILABLE,
  type AuditLogger,
  type GetDocumentInput,
  type KnowledgeServiceOptions,
  type ProjectRuntime,
  type ProjectSummaryInput,
  type SearchInput,
  type ToolResponse,
  type Via,
  type ViaStatus,
} from './service.js';
