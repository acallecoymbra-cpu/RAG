/** Nombre del paquete. */
export const packageName = '@qakb/store' as const;

export {
  INDEX_TABLES,
  PgVectorStore,
  checkDatabase,
  hnswIndexName,
  toVectorLiteral,
  type DatabaseHealth,
} from './pgvector-store.js';
