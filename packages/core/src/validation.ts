import * as z from 'zod';

import { ConfigError } from './errors.js';

/** Mensajes de zod en español (locale oficial de zod 4), aplicados por llamada y sin estado global. */
const ES = z.locales.es();

/**
 * Convierte la ruta de un issue de zod a la notación legible `sources[2].pii.enabled`.
 * La raíz se representa como `(raíz)`.
 */
export function formatIssuePath(path: readonly PropertyKey[]): string {
  let out = '';
  for (const segment of path) {
    if (typeof segment === 'number') out += `[${segment}]`;
    else out += out === '' ? String(segment) : `.${String(segment)}`;
  }
  return out === '' ? '(raíz)' : out;
}

/**
 * Valida `data` contra `schema` con mensajes en español.
 *
 * Si falla, lanza un {@link ConfigError} con `header` y una línea por problema (`ruta: mensaje`).
 * Nunca incluye los valores recibidos, para no filtrar secretos.
 */
export function parseOrThrow<S extends z.ZodType>(
  schema: S,
  data: unknown,
  header: string,
): z.output<S> {
  const result = schema.safeParse(data, { error: ES.localeError });
  if (result.success) return result.data;
  const issues = result.error.issues.map((i) => `${formatIssuePath(i.path)}: ${i.message}`);
  throw new ConfigError([header, ...issues.map((i) => `  - ${i}`)].join('\n'), issues);
}
