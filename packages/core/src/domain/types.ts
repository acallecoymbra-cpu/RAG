import * as z from 'zod';

/**
 * Tipos de dominio. El esquema zod es la fuente de verdad; los tipos TS se derivan con `z.output`.
 * Se validan en cada frontera (corpus, respuestas de APIs, entrada MCP), no dentro del núcleo.
 */

/** Identificador de proyecto: slug en minúsculas. Es también el nombre de su carpeta en `projects/`. */
export const ProjectIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, {
  error: 'debe ser un slug: minúsculas, dígitos y guiones (máx. 63), sin empezar por guion',
});

/** Tipos de fuente de conocimiento de un equipo de QA. */
export const SourceTypeSchema = z.enum([
  'user_story',
  'test_case',
  'bug',
  'business_rule',
  'api_spec',
  'test_code',
]);
export type SourceType = z.output<typeof SourceTypeSchema>;

/** Valor de metadato filtrable: escalar o lista de textos (por ejemplo, etiquetas). */
export const MetadataValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
]);
export const MetadataSchema = z.record(z.string(), MetadataValueSchema);
export type Metadata = z.output<typeof MetadataSchema>;

/** Procedencia de los datos: inventados (synthetic) o de un sistema real (real). */
export const ClassificationSchema = z.enum(['synthetic', 'real']);
export type Classification = z.output<typeof ClassificationSchema>;

/** sha256 en hexadecimal (64 caracteres). */
export const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, { error: 'debe ser un sha256 hex' });

/** Documento de una fuente, ya normalizado y con la PII enmascarada (lo que entra al chunking). */
export const SourceDocumentSchema = z.strictObject({
  /** `<projectId>:<sourceType>:<externalId>` (ver `documentId`). */
  id: z.string().min(1),
  projectId: ProjectIdSchema,
  sourceType: SourceTypeSchema,
  /** ID en el sistema de origen (ruta del archivo, clave del ticket…). */
  externalId: z.string().min(1),
  /** Heredada de la fuente en project.yaml (no se puede declarar por documento). */
  classification: ClassificationSchema,
  title: z.string(),
  text: z.string(),
  /**
   * `documentHash(rulesVersion, texto)`: sha256 del texto normalizado Y enmascarado, con la versión
   * de las reglas en la entrada (ADR 0005). Nunca se calcula sobre el texto original.
   */
  contentHash: Sha256Schema,
  metadata: MetadataSchema.default({}),
  /** Enlace al original, si existe. */
  uri: z.string().optional(),
  /** Idioma principal (ISO 639-1), si se conoce. */
  language: z.string().length(2).optional(),
  /** Fecha de última modificación en el origen (ISO 8601). */
  updatedAt: z.iso.datetime({ offset: true }).optional(),
});
export type SourceDocument = z.output<typeof SourceDocumentSchema>;

/** Fragmento de un documento: la unidad que se embebe, se indexa y se recupera. */
export const ChunkSchema = z.strictObject({
  /** `<documentId>#<index>@<hash8>` (ver `chunkId`). */
  id: z.string().min(1),
  documentId: z.string().min(1),
  projectId: ProjectIdSchema,
  sourceType: SourceTypeSchema,
  /** Posición del fragmento dentro del documento, desde 0. */
  index: z.int().nonnegative(),
  text: z.string().min(1),
  /** Contexto situacional generado (contextualización); se antepone al texto al embeber. */
  context: z.string().optional(),
  /** sha256 del texto del fragmento (y su contexto, si lo hay). */
  contentHash: Sha256Schema,
  /** Tokens estimados del fragmento. */
  tokenCount: z.int().nonnegative().optional(),
  metadata: MetadataSchema.default({}),
  /**
   * IDs de QA que referencia (forma canónica de `ids.patterns`): el `externalId` de su documento y
   * los que aparecen en su texto o en los metadatos del documento. Base de la búsqueda exacta por ID.
   */
  refIds: z.array(z.string().min(1)).optional(),
});
export type Chunk = z.output<typeof ChunkSchema>;

/** Fragmento con su vector, listo para guardarse en el store. */
export interface EmbeddedChunk {
  readonly chunk: Chunk;
  readonly embedding: readonly number[];
  /** Modelo que generó el vector (no se mezclan modelos en un mismo índice). */
  readonly embeddingModel: string;
}

/** Fragmento recuperado con su puntuación. Su contenido es NO confiable (CLAUDE.md §2.6). */
export const RetrievedChunkSchema = z.strictObject({
  chunk: ChunkSchema,
  /** Puntuación final (mayor es mejor). Su escala depende de la etapa que la produjo. */
  score: z.number(),
  /** Posición final, desde 1. */
  rank: z.int().positive(),
  /** Búsquedas que lo encontraron. */
  matchedBy: z.array(z.enum(['vector', 'lexical', 'id'])).min(1),
  /** Documento al que pertenece (para citarlo: externalId, título y enlace). */
  document: z
    .strictObject({
      externalId: z.string().min(1),
      title: z.string(),
      uri: z.string().optional(),
    })
    .optional(),
  /** Puntuaciones parciales, para depurar y evaluar. */
  scores: z
    .strictObject({
      vector: z.number().optional(),
      lexical: z.number().optional(),
      id: z.number().optional(),
      fused: z.number().optional(),
      rerank: z.number().optional(),
    })
    .default({}),
});
export type RetrievedChunk = z.output<typeof RetrievedChunkSchema>;

/** Filtros por metadatos y tipo de fuente. */
export const QueryFiltersSchema = z.strictObject({
  sourceTypes: z.array(SourceTypeSchema).min(1).optional(),
  /** Igualdad exacta; si el metadato es una lista, basta con que contenga el valor. */
  metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  /**
   * El metadato (texto o lista de textos) contiene AL MENOS UNO de estos valores.
   * Ejemplo: `{ tags: ['pagos', 'web'] }`.
   */
  metadataAny: z.record(z.string(), z.array(z.string()).min(1)).optional(),
  /**
   * Excluye los fragmentos cuyo metadato tenga alguno de estos valores (o, si es una lista, los
   * contenga). Un fragmento SIN ese metadato no se excluye. Ejemplo: `{ status: ['deprecated'] }`.
   */
  excludeMetadata: z
    .record(z.string(), z.array(z.union([z.string(), z.number(), z.boolean()])).min(1))
    .optional(),
});
export type QueryFilters = z.output<typeof QueryFiltersSchema>;

/**
 * Presupuesto de un tipo de fuente en el resultado de una búsqueda (etapa 6, ADR 0009):
 * - `min`: cuota reservada. Si hay candidatos de ese tipo, el resultado trae al menos `min`.
 * - `max`: tope. Nunca más de `max` fragmentos de ese tipo.
 * Un número suelto equivale a `{ max: n }` (compatibilidad con la forma anterior).
 */
export const TypeBudgetSchema = z.union([
  z
    .int()
    .nonnegative()
    .transform((max): { min?: number; max?: number } => ({ max })),
  z
    .strictObject({
      min: z.int().nonnegative().optional(),
      max: z.int().nonnegative().optional(),
    })
    .refine((b) => b.min === undefined || b.max === undefined || b.min <= b.max, {
      error: 'min no puede ser mayor que max',
    }),
]);
export type TypeBudget = z.output<typeof TypeBudgetSchema>;

/** Presupuesto por tipo de fuente. */
export const BudgetSchema = z.partialRecord(SourceTypeSchema, TypeBudgetSchema);
export type Budget = z.output<typeof BudgetSchema>;

/** Suma de las cuotas mínimas de un presupuesto. */
export function budgetMinSum(budget: Budget): number {
  return Object.values(budget).reduce((n, b) => n + (b?.min ?? 0), 0);
}

/** Consulta de recuperación. */
export const QuerySchema = z.strictObject({
  projectId: ProjectIdSchema,
  text: z.string().trim().min(1, { error: 'la consulta no puede estar vacía' }),
  topK: z.int().min(1).max(100).default(10),
  filters: QueryFiltersSchema.optional(),
  /** Presupuesto por tipo de fuente en el resultado (cuota mínima y tope). */
  budget: BudgetSchema.optional(),
});
export type Query = z.output<typeof QuerySchema>;
export type QueryInput = z.input<typeof QuerySchema>;
