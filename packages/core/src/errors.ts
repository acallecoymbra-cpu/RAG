/**
 * Códigos de error estables. Se amplían en etapas posteriores; nunca se reutiliza ni renombra uno existente.
 */
export const ErrorCode = {
  /** Configuración (entorno o project.yaml) ausente o inválida. */
  ConfigInvalid: 'CONFIG_INVALID',
  /** No existe `projects/<id>/project.yaml`. */
  ProjectNotFound: 'PROJECT_NOT_FOUND',
  /** Un argumento viola el contrato de una función (por ejemplo, un ID mal formado). */
  InvalidArgument: 'INVALID_ARGUMENT',
  /** Un vector no tiene la dimensión que espera el embedder o el store. */
  DimensionMismatch: 'DIMENSION_MISMATCH',
  /** Un documento de una fuente no se pudo leer, parsear o validar. */
  IngestDocumentInvalid: 'INGEST_DOCUMENT_INVALID',
  /** Un servicio externo (LLM, embeddings…) falló tras agotar los reintentos. */
  ExternalServiceFailed: 'EXTERNAL_SERVICE_FAILED',
  /** Otra indexación del mismo proyecto está en curso (advisory lock ocupado). */
  IndexLocked: 'INDEX_LOCKED',
  /** El índice se creó con otro modelo o dimensión de embeddings: hace falta `--reindex`. */
  IndexModelMismatch: 'INDEX_MODEL_MISMATCH',
  /** La ingesta iba a borrar más documentos de una fuente que el umbral permitido. */
  MassDeleteBlocked: 'MASS_DELETE_BLOCKED',
  /** Fallaron TODAS las vías de recuperación (léxica, vectorial y por ID). */
  RetrievalFailed: 'RETRIEVAL_FAILED',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** Error base de la aplicación: siempre lleva un código estable y, opcionalmente, la causa original. */
export class AppError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** Configuración (entorno o project.yaml) ausente o inválida. Se lanza al arrancar. */
export class ConfigError extends AppError {
  /** Lista legible de problemas, uno por campo (`ruta: mensaje`). */
  readonly issues: readonly string[];

  constructor(message: string, issues: readonly string[], options?: { cause?: unknown }) {
    super(ErrorCode.ConfigInvalid, message, options);
    this.issues = issues;
  }
}

/** `projects/<id>/project.yaml` no existe. */
export class ProjectNotFoundError extends AppError {
  readonly projectId: string;

  constructor(projectId: string, path: string) {
    super(ErrorCode.ProjectNotFound, `No existe el proyecto '${projectId}': falta ${path}`);
    this.projectId = projectId;
  }
}

/** Un argumento no cumple el contrato de la función. */
export class InvalidArgumentError extends AppError {
  constructor(message: string) {
    super(ErrorCode.InvalidArgument, message);
  }
}

/** Un vector tiene una dimensión distinta de la esperada. */
export class DimensionMismatchError extends AppError {
  readonly expected: number;
  readonly actual: number;

  constructor(expected: number, actual: number, context: string) {
    super(
      ErrorCode.DimensionMismatch,
      `${context}: se esperaban ${expected} dimensiones y llegaron ${actual}`,
    );
    this.expected = expected;
    this.actual = actual;
  }
}

/** Un documento concreto no se pudo ingerir. La ingesta lo reporta y continúa con el resto. */
export class IngestError extends AppError {
  readonly sourceId: string;
  /** Ruta o identificador del documento en la fuente. */
  readonly location: string;

  constructor(sourceId: string, location: string, reason: string, options?: { cause?: unknown }) {
    super(ErrorCode.IngestDocumentInvalid, `${sourceId}: ${location}: ${reason}`, options);
    this.sourceId = sourceId;
    this.location = location;
  }
}

/**
 * Fallo de un servicio externo tras los reintentos del adaptador. El mensaje nunca incluye el
 * contenido enviado (prompts, documentos): solo el proveedor, el estado y el tipo de error.
 */
export class ExternalServiceError extends AppError {
  readonly provider: string;
  /** Código HTTP, si lo hubo. */
  readonly status: number | undefined;
  /** true si reintentar más tarde podría funcionar (429, 5xx, red, timeout). */
  readonly retryable: boolean;

  constructor(
    provider: string,
    message: string,
    details: { status?: number; retryable: boolean; cause?: unknown },
  ) {
    super(ErrorCode.ExternalServiceFailed, `${provider}: ${message}`, { cause: details.cause });
    this.provider = provider;
    this.status = details.status;
    this.retryable = details.retryable;
  }
}

/** Otra indexación del mismo proyecto está en curso. La segunda falla de forma controlada. */
export class IndexLockedError extends AppError {
  readonly projectId: string;

  constructor(projectId: string) {
    super(
      ErrorCode.IndexLocked,
      `Ya hay una indexación en curso del proyecto '${projectId}'. Espera a que termine y vuelve a intentarlo.`,
    );
    this.projectId = projectId;
  }
}

/** El índice existente usa otro modelo o dimensión: mezclar vectores no tiene sentido. */
export class IndexModelMismatchError extends AppError {
  readonly indexed: { readonly embeddingModel: string; readonly dimensions: number };
  readonly configured: { readonly embeddingModel: string; readonly dimensions: number };

  constructor(
    projectId: string,
    indexed: { embeddingModel: string; dimensions: number },
    configured: { embeddingModel: string; dimensions: number },
  ) {
    super(
      ErrorCode.IndexModelMismatch,
      `El índice del proyecto '${projectId}' se creó con ${indexed.embeddingModel} (${indexed.dimensions} dimensiones) ` +
        `y la configuración usa ${configured.embeddingModel} (${configured.dimensions}). ` +
        'No se mezclan modelos: ejecuta la ingesta con --reindex para reconstruir el índice.',
    );
    this.indexed = indexed;
    this.configured = configured;
  }
}

/**
 * Freno contra borrados masivos: la ingesta iba a eliminar de una fuente más documentos que
 * `store.maxDeleteRatio`. Se aborta sin borrar ni escribir nada; `--allow-mass-delete` lo permite.
 */
export class MassDeleteBlockedError extends AppError {
  readonly violations: readonly {
    readonly sourceType: string;
    readonly toDelete: number;
    readonly indexed: number;
  }[];

  constructor(
    projectId: string,
    maxRatio: number,
    violations: readonly { sourceType: string; toDelete: number; indexed: number }[],
  ) {
    const detail = violations
      .map(
        (v) =>
          `${v.sourceType}: ${v.toDelete} de ${v.indexed} (${Math.round((100 * v.toDelete) / v.indexed)} %)`,
      )
      .join('; ');
    super(
      ErrorCode.MassDeleteBlocked,
      `La ingesta del proyecto '${projectId}' iba a borrar más del ${Math.round(maxRatio * 100)} % de los ` +
        `documentos indexados de una fuente (${detail}). Suele indicar una fuente mal configurada o ` +
        'inaccesible. No se ha borrado ni escrito nada. Si el borrado es intencionado, repite con ' +
        '--allow-mass-delete.',
    );
    this.violations = violations;
  }
}

/**
 * Fallaron todas las vías de búsqueda. Si falla solo alguna (por ejemplo, el embedder no responde),
 * la recuperación devuelve lo de las demás y lo indica en `degraded`; este error es el último recurso.
 */
export class RetrievalFailedError extends AppError {
  readonly failures: readonly { readonly via: string; readonly reason: string }[];

  constructor(failures: readonly { via: string; reason: string }[]) {
    super(
      ErrorCode.RetrievalFailed,
      `Fallaron todas las vías de búsqueda: ${failures.map((f) => `${f.via} (${f.reason})`).join('; ')}`,
    );
    this.failures = failures;
  }
}
