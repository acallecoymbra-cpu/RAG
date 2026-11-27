/**
 * Códigos de error estables. Se amplían en etapas posteriores; nunca se reutiliza ni renombra uno existente.
 */
export const ErrorCode = {
  ConfigInvalid: 'CONFIG_INVALID',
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
  /** Lista legible de problemas, uno por campo. */
  readonly issues: readonly string[];

  constructor(message: string, issues: readonly string[], options?: { cause?: unknown }) {
    super(ErrorCode.ConfigInvalid, message, options);
    this.issues = issues;
  }
}
