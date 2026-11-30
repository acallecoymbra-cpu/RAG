/**
 * Puertos del núcleo (arquitectura hexagonal). El núcleo depende solo de estas interfaces;
 * cada dependencia externa vive en un adaptador de otro paquete y tiene un fake determinista
 * en `@qakb/core/testing`.
 *
 * Reglas comunes a todos los adaptadores (CLAUDE.md §5):
 * - toda llamada de red tiene timeout, reintentos con backoff exponencial y jitter (solo para
 *   errores reintentables) y límite de concurrencia;
 * - las respuestas externas se validan con zod antes de devolverse;
 * - los errores se lanzan como subclases de `AppError` con código estable.
 */
import type {
  Chunk,
  EmbeddedChunk,
  QueryFilters,
  RetrievedChunk,
  SourceDocument,
  SourceType,
} from '../domain/types.js';

/** Opciones de cancelación comunes. */
export interface CallOptions {
  /** Cancela la operación (por ejemplo, al cerrar el servidor MCP). */
  readonly signal?: AbortSignal;
}

// ───────────────────────────── Ingesta ─────────────────────────────

/** Documento tal como sale de la fuente, antes de normalizar y enmascarar. */
export interface RawSourceDocument {
  readonly externalId: string;
  /** Ruta o ubicación en la fuente, para reportar errores. */
  readonly location?: string;
  readonly title: string;
  readonly text: string;
  readonly metadata?: Readonly<Record<string, string | number | boolean | readonly string[]>>;
  readonly uri?: string;
  readonly updatedAt?: string;
}

/** Un elemento de la fuente que no se pudo leer o parsear. */
export interface SourceItemError {
  readonly location: string;
  readonly reason: string;
}

export interface ListOptions extends CallOptions {
  /** Recibe los elementos que no se pudieron leer: el conector los reporta y sigue. */
  readonly onError?: (error: SourceItemError) => void;
}

/**
 * Lee documentos de una fuente (carpeta del corpus, Azure DevOps, Jira…).
 * Es de solo lectura: nunca modifica la fuente.
 */
export interface SourceConnector {
  /** ID de la fuente en `project.yaml` (`sources[].id`). */
  readonly sourceId: string;
  readonly sourceType: SourceType;
  /**
   * Recorre todos los documentos de la fuente. El orden debe ser estable entre ejecuciones
   * para que la ingesta sea determinista.
   */
  list(options?: ListOptions): AsyncIterable<RawSourceDocument>;
}

/** Tipo de dato personal detectado. */
export type PiiKind = 'email' | 'phone' | 'iban' | 'card' | 'national_id' | 'person_name';

/** Entrada del enmascarado: todos los textos de UN documento (título, cuerpo, metadatos). */
export interface PiiMaskInput {
  readonly texts: readonly string[];
  /** Nombres de persona conocidos (por ejemplo, de campos `reporter`): se enmascaran donde aparezcan. */
  readonly personNames?: readonly string[];
}

/** Resultado del enmascarado: nunca incluye los valores originales. */
export interface PiiMaskResult {
  /** Los textos enmascarados, en el mismo orden. */
  readonly texts: readonly string[];
  /** Cuántas ocurrencias de cada tipo se enmascararon. */
  readonly findings: Readonly<Partial<Record<PiiKind, number>>>;
}

/**
 * Enmascara datos personales. Se aplica ANTES del chunking y no se puede desactivar en `prod`
 * (CLAUDE.md §2.6).
 *
 * - Determinista: el mismo texto produce el mismo resultado, para que el hash sea estable.
 * - Reemplazo consistente dentro de un documento: el mismo valor recibe el mismo marcador
 *   (`<EMAIL_1>`) en todos sus textos.
 * - Nunca enmascara identificadores protegidos del dominio de QA (TC-45, #231…).
 */
export interface PiiMasker {
  /** Versión de las reglas efectivas: forma parte del hash de los documentos (ADR 0005). */
  readonly version: string;
  mask(input: PiiMaskInput): Promise<PiiMaskResult>;
}

// ───────────────────────────── Chunking ─────────────────────────────

/** Trocea un documento en fragmentos. Función pura: mismo documento, mismos fragmentos e IDs. */
export interface Chunker {
  /** Versión del algoritmo; entra en la `pipelineVersion` de los documentos (cambiarla reprocesa). */
  readonly version?: string;
  chunk(document: SourceDocument): readonly Chunk[];
}

/**
 * Añade contexto situacional a cada fragmento (contextual retrieval), normalmente con un LLM.
 * Debe cachear por `contentHash` para que reingestar sin cambios no tenga coste.
 */
export interface Contextualizer {
  /** Versión del prompt/modelo; entra en la `pipelineVersion` de los tipos que se contextualizan. */
  readonly version?: string;
  contextualize(
    document: SourceDocument,
    chunks: readonly Chunk[],
    options?: CallOptions,
  ): Promise<readonly Chunk[]>;
}

// ───────────────────────────── Embeddings y store ─────────────────────────────

/** Para qué se embebe un texto: algunos modelos (Voyage) optimizan distinto consulta y documento. */
export type EmbeddingInputType = 'query' | 'document';

/** Convierte textos en vectores. */
export interface Embedder {
  /** Identificador estable del modelo (`voyage:voyage-4@1024`). Se guarda junto a cada vector. */
  readonly modelId: string;
  /** Dimensión de todos los vectores que devuelve. */
  readonly dimensions: number;
  /**
   * Devuelve un vector por texto, en el mismo orden. El adaptador divide en lotes según los
   * límites del proveedor. Lanza `DimensionMismatchError` si el proveedor devuelve otra dimensión.
   */
  embed(
    texts: readonly string[],
    inputType: EmbeddingInputType,
    options?: CallOptions,
  ): Promise<number[][]>;
}

/** Opciones de búsqueda en el store. */
export interface SearchOptions extends CallOptions {
  readonly topK: number;
  readonly filters?: QueryFilters;
}

/** Opciones de `getDocument`. */
export interface GetDocumentOptions extends CallOptions {
  /** Solo documentos de este tipo (un mismo externalId puede existir en dos tipos). */
  readonly sourceType?: SourceType;
}

/**
 * Un documento ACTIVO tal como está en el índice (ya normalizado y enmascarado) y sus fragmentos en
 * orden. Es lo único que puede devolver el servidor MCP: nunca se relee la fuente.
 */
export interface StoredDocument {
  readonly id: string;
  readonly projectId: string;
  readonly sourceType: SourceType;
  readonly externalId: string;
  readonly title: string;
  readonly uri?: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly contentHash: string;
  readonly indexedAt?: Date;
  readonly chunks: readonly Chunk[];
}

/** Estadísticas de un proyecto en el store. */
export interface StoreStats {
  /** Documentos activos (sin contar los marcados como borrados). */
  readonly documents: number;
  readonly chunks: number;
  /** Modelos de embedding presentes (más de uno indica una migración a medias). */
  readonly embeddingModels: readonly string[];
  /** Documentos y chunks por tipo de fuente. */
  readonly byType?: Readonly<Partial<Record<SourceType, { documents: number; chunks: number }>>>;
}

/** Modelo y dimensión con los que se indexó un proyecto. No se mezclan modelos. */
export interface IndexMeta {
  readonly embeddingModel: string;
  readonly dimensions: number;
}

/** Contadores de una ejecución de indexación. */
export interface IndexRunCounters {
  readonly added: number;
  readonly updated: number;
  readonly deleted: number;
  readonly unchanged: number;
  readonly failed: number;
}

/** Registro de una ejecución (tabla `index_runs`). */
export interface IndexRunRecord {
  readonly id: string;
  readonly projectId: string;
  readonly startedAt: Date;
  readonly finishedAt?: Date;
  readonly status: 'running' | 'succeeded' | 'failed';
  readonly embeddingModel: string;
  readonly reindex: boolean;
  readonly counters: IndexRunCounters;
  /** Errores por documento (ubicación y motivo, nunca contenido). */
  readonly errors: readonly { readonly location: string; readonly reason: string }[];
}

/** Qué hacer con un documento que desapareció de la fuente. */
export type DeletedDocumentMode = 'delete' | 'tombstone';

/**
 * Estado indexado de un documento: su hash de contenido y la versión del pipeline (chunking,
 * extracción de IDs y la configuración del proyecto que les afecta) con la que se procesó. Si
 * cualquiera de los dos cambia, la ingesta incremental lo reprocesa.
 */
export interface IndexedDocumentState {
  readonly contentHash: string;
  readonly pipelineVersion: string;
}

export interface ReplaceDocumentOptions extends CallOptions {
  /** Versión del pipeline con la que se generaron los chunks (vacía si no se indica). */
  readonly pipelineVersion?: string;
}

/**
 * Almacén de fragmentos y vectores. Todas las operaciones están aisladas por `projectId`:
 * una consulta nunca devuelve datos de otro proyecto.
 */
export interface VectorStore {
  /** Inserta o reemplaza fragmentos por `chunk.id`. Idempotente. */
  upsert(projectId: string, chunks: readonly EmbeddedChunk[], options?: CallOptions): Promise<void>;
  /** Borra todos los fragmentos de un documento. Devuelve cuántos borró. */
  deleteByDocument(projectId: string, documentId: string, options?: CallOptions): Promise<number>;
  /** Búsqueda semántica por similitud de vectores; `score` mayor es mejor. */
  searchVector(
    projectId: string,
    embedding: readonly number[],
    options: SearchOptions,
  ): Promise<RetrievedChunk[]>;
  /**
   * Búsqueda léxica (tsvector `simple` + `unaccent`); `score` mayor es mejor. El texto se convierte
   * en términos con `lexicalTerms` (core): sin stopwords en español e inglés y unidos con OR, para
   * que una story larga recupere candidatos aunque no contenga todos los términos.
   */
  searchLexical(projectId: string, text: string, options: SearchOptions): Promise<RetrievedChunk[]>;
  /**
   * Búsqueda EXACTA por ID canónico (`chunks.ref_ids`). Primero los fragmentos del documento cuyo
   * `externalId` es uno de los IDs pedidos; después, los que los mencionan.
   */
  searchIds(
    projectId: string,
    ids: readonly string[],
    options: SearchOptions,
  ): Promise<RetrievedChunk[]>;
  /** `documentId → contentHash` de los documentos ACTIVOS. */
  getDocumentHashes(projectId: string, options?: CallOptions): Promise<Map<string, string>>;
  /** `documentId → estado indexado` de los documentos ACTIVOS: base de la ingesta incremental. */
  getDocumentStates(
    projectId: string,
    options?: CallOptions,
  ): Promise<Map<string, IndexedDocumentState>>;
  stats(projectId: string, options?: CallOptions): Promise<StoreStats>;
  /**
   * Documentos ACTIVOS con ese `externalId` (uno por tipo como mucho) y sus fragmentos ordenados.
   * Lista vacía si no existe. Solo lee el índice.
   */
  getDocument(
    projectId: string,
    externalId: string,
    options?: GetDocumentOptions,
  ): Promise<StoredDocument[]>;

  /**
   * Sustituye un documento y todos sus chunks en UNA transacción: o queda la versión nueva
   * completa o la anterior. Así el hash de un documento solo se registra con sus chunks guardados.
   */
  replaceDocument(
    projectId: string,
    document: SourceDocument,
    chunks: readonly EmbeddedChunk[],
    options?: ReplaceDocumentOptions,
  ): Promise<void>;
  /** Quita un documento que ya no está en la fuente: lo borra o lo marca como borrado. */
  removeDocument(
    projectId: string,
    documentId: string,
    mode: DeletedDocumentMode,
    options?: CallOptions,
  ): Promise<void>;

  /** Modelo y dimensión con los que se indexó el proyecto (undefined si nunca se indexó). */
  getIndexMeta(projectId: string, options?: CallOptions): Promise<IndexMeta | undefined>;
  /** Fija el modelo del proyecto la primera vez (y prepara el índice vectorial de su dimensión). */
  initIndex(projectId: string, meta: IndexMeta, options?: CallOptions): Promise<void>;
  /** Borra todo el índice del proyecto y lo prepara para otro modelo (`--reindex`). */
  resetIndex(projectId: string, meta: IndexMeta, options?: CallOptions): Promise<void>;

  /** Registra el inicio de una ejecución y devuelve su ID. */
  startRun(
    projectId: string,
    info: { embeddingModel: string; reindex: boolean },
    options?: CallOptions,
  ): Promise<string>;
  /** Cierra una ejecución con su estado, contadores y errores. */
  finishRun(
    runId: string,
    result: Pick<IndexRunRecord, 'status' | 'counters' | 'errors'>,
    options?: CallOptions,
  ): Promise<void>;
  /** Última ejecución del proyecto (para `doctor`). */
  lastRun(projectId: string, options?: CallOptions): Promise<IndexRunRecord | undefined>;

  /**
   * Ejecuta `task` con el bloqueo exclusivo de indexación del proyecto. Si otro proceso lo tiene,
   * lanza `IndexLockedError` sin esperar.
   */
  withProjectLock<T>(projectId: string, task: () => Promise<T>): Promise<T>;
}

/** Reordena candidatos por relevancia respecto a la consulta. */
export interface Reranker {
  /** Devuelve como mucho `topK` candidatos, reordenados, con `scores.rerank` y `rank` recalculado. */
  rerank(
    query: string,
    candidates: readonly RetrievedChunk[],
    topK: number,
    options?: CallOptions,
  ): Promise<RetrievedChunk[]>;
}

// ───────────────────────────── LLM ─────────────────────────────

export interface LlmMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

export interface LlmRequest extends CallOptions {
  /** Si se omite, el adaptador usa el modelo por defecto de la configuración. */
  readonly model?: string;
  readonly system?: string;
  readonly messages: readonly LlmMessage[];
  readonly maxTokens: number;
  /**
   * Esfuerzo del modelo (`output_config.effort` en Anthropic). Para tareas cortas y masivas, `low`.
   * No hay `temperature`: los modelos actuales la rechazan (ADR 0006).
   */
  readonly effort?: 'low' | 'medium' | 'high';
}

export interface LlmResponse {
  readonly text: string;
  readonly model: string;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
  /** `refusal`: el modelo declinó por seguridad; el texto puede estar vacío. */
  readonly stopReason: 'end_turn' | 'max_tokens' | 'stop_sequence' | 'refusal' | 'other';
}

/** Cliente de un modelo de lenguaje. */
export interface LlmClient {
  complete(request: LlmRequest): Promise<LlmResponse>;
}

/**
 * Caché clave-valor persistente para resultados caros y deterministas (por ejemplo, el contexto
 * generado por el LLM para un fragmento). La clave la calcula quien la usa e incluye todo lo que
 * invalida el valor (hashes, modelo, versión del prompt).
 */
export interface KeyValueCache {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
}

// ───────────────────────────── Integraciones ─────────────────────────────

/** Elemento de trabajo de un tracker (user story, bug, test case). */
export interface WorkItem {
  readonly id: string;
  readonly type: string;
  readonly title: string;
  readonly description: string;
  readonly state: string;
  readonly url?: string;
  readonly fields: Readonly<Record<string, string | number | boolean | null>>;
}

/** Propuesta de elemento de trabajo. Nunca se crea sin aprobación humana. */
export interface WorkItemDraft {
  readonly type: string;
  readonly title: string;
  readonly description: string;
  readonly fields?: Readonly<Record<string, string | number | boolean>>;
}

/** Borrador pendiente de aprobación humana. */
export interface DraftRef {
  readonly draftId: string;
  readonly status: 'pending_approval';
  /** Enlace o instrucción para que una persona lo revise y apruebe. */
  readonly reviewUrl?: string;
}

/**
 * Gestor de tickets (Azure DevOps, Jira). La lectura es libre; la escritura solo crea borradores
 * que requieren aprobación humana explícita (CLAUDE.md §2.6).
 */
export interface TicketTracker {
  getWorkItem(id: string, options?: CallOptions): Promise<WorkItem | undefined>;
  createDraft(draft: WorkItemDraft, options?: CallOptions): Promise<DraftRef>;
}

export type CiRunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface CiRun {
  readonly id: string;
  readonly status: CiRunStatus;
  readonly url?: string;
}

/** Petición de ejecución de un pipeline. */
export interface CiRunRequest {
  readonly pipeline: string;
  readonly ref: string;
  readonly parameters?: Readonly<Record<string, string>>;
}

/**
 * Proveedor de CI (GitHub Actions, Azure Pipelines, Jenkins). Lanzar un pipeline solo crea un
 * borrador pendiente de aprobación; nunca se ejecuta nada contra producción.
 */
export interface CiProvider {
  getRun(runId: string, options?: CallOptions): Promise<CiRun | undefined>;
  requestRun(request: CiRunRequest, options?: CallOptions): Promise<DraftRef>;
}

// ───────────────────────────── Utilidades ─────────────────────────────

/** Fuente de tiempo inyectable (los tests usan un reloj fijo). */
export interface Clock {
  now(): Date;
}

/** Generador de IDs no deterministas (correlationId, borradores). Los tests usan uno secuencial. */
export interface IdGenerator {
  next(): string;
}
