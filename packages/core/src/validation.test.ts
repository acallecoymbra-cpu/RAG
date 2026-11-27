import { describe, expect, it } from 'vitest';
import * as z from 'zod';

import { ConfigError } from './errors.js';
import { formatIssuePath, parseOrThrow } from './validation.js';

describe('formatIssuePath', () => {
  it('usa corchetes para índices y puntos para claves', () => {
    expect(formatIssuePath(['sources', 2, 'pii', 'enabled'])).toBe('sources[2].pii.enabled');
    expect(formatIssuePath([0, 'a'])).toBe('[0].a');
    expect(formatIssuePath([])).toBe('(raíz)');
  });
});

describe('parseOrThrow', () => {
  const schema = z.strictObject({ n: z.number(), tags: z.array(z.string()) });

  it('devuelve los datos válidos', () => {
    expect(parseOrThrow(schema, { n: 1, tags: [] }, 'x')).toEqual({ n: 1, tags: [] });
  });

  it('lanza un ConfigError con mensajes en español y la ruta exacta', () => {
    let error: unknown;
    try {
      parseOrThrow(schema, { n: 'uno', tags: ['a', 3], extra: true }, 'Cabecera:');
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const { issues, message } = error as ConfigError;
    expect(issues).toEqual([
      'n: Entrada inválida: se esperaba número, recibido texto',
      'tags[1]: Entrada inválida: se esperaba texto, recibido número',
      '(raíz): Llave desconocida: "extra"',
    ]);
    expect(message.split('\n')[0]).toBe('Cabecera:');
  });

  it('los mensajes propios del esquema tienen prioridad sobre el locale', () => {
    const s = z.object({ a: z.string({ error: 'es obligatoria' }) });
    expect(() => parseOrThrow(s, {}, 'x')).toThrowError(
      expect.objectContaining({ issues: ['a: es obligatoria'] }),
    );
  });
});
