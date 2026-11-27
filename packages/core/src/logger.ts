import { randomUUID } from 'node:crypto';

import { pino, type DestinationStream, type Logger, type LoggerOptions } from 'pino';

/** Claves cuyo valor nunca debe aparecer en un log, en cualquier capitalización habitual. */
export const SENSITIVE_KEYS = [
  'apiKey',
  'api_key',
  'apikey',
  'token',
  'accessToken',
  'refreshToken',
  'password',
  'secret',
  'authorization',
  'Authorization',
  'cookie',
  'Cookie',
] as const;

/** Profundidad máxima de anidamiento cubierta por la redacción (pino no admite comodines recursivos). */
const REDACT_DEPTH = 4;

export const REDACTED = '[REDACTED]';

/** Construye las rutas de redacción de pino para cada clave sensible hasta {@link REDACT_DEPTH} niveles. */
export function buildRedactPaths(keys: readonly string[] = SENSITIVE_KEYS): string[] {
  const paths: string[] = [];
  for (const key of keys) {
    for (let depth = 0; depth < REDACT_DEPTH; depth++) {
      paths.push([...Array.from({ length: depth }, () => '*'), key].join('.'));
    }
  }
  return paths;
}

export interface CreateLoggerOptions {
  level?: LoggerOptions['level'];
  /** Identificador de correlación de la operación. Si no se indica, se genera uno. */
  correlationId?: string;
  /** Nombre del componente que emite los logs (por ejemplo, `ingest`). */
  name?: string;
  /** Destino alternativo (tests). Por defecto, stdout; el servidor MCP en stdio usará stderr. */
  destination?: DestinationStream;
}

/** Crea un logger JSON estructurado con `correlationId` y redacción automática de campos sensibles. */
export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const correlationId = options.correlationId ?? randomUUID();
  const config: LoggerOptions = {
    level: options.level ?? 'info',
    base: { correlationId, ...(options.name ? { name: options.name } : {}) },
    redact: { paths: buildRedactPaths(), censor: REDACTED },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
  return options.destination ? pino(config, options.destination) : pino(config);
}

export type { Logger };
