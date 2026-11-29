import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { BaseEnvSchema } from './env.js';
import { describe, expect, it } from 'vitest';

/**
 * `.env.example` documenta cada variable del esquema de entorno (CLAUDE.md §2.6) y nada más.
 * Solo se comparan NOMBRES de variables; los valores nunca se guardan ni se imprimen.
 */
const file = join(import.meta.dirname, '..', '..', '..', '.env.example');

function declaredNames(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1])
    .filter((name): name is string => name !== undefined)
    .sort();
}

/**
 * Variables secretas (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`) que tienen VALOR en
 * `.env.example`. Devuelve solo NOMBRES: el valor se evalúa aquí dentro (vacío o no) y nunca sale de
 * esta función, ni en el resultado ni en el mensaje de fallo del test.
 */
const SECRET_NAME = /(?:_API_KEY|_TOKEN|_SECRET|_PASSWORD)$/;

function secretNamesWithValue(text: string): string[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    const name = m?.[1];
    if (name === undefined || !SECRET_NAME.test(name)) return [];
    const value = (m?.[2] ?? '')
      .replace(/(^|\s+)#.*$/, '')
      .trim()
      .replace(/^(['"])(.*)\1$/, '$2');
    return value === '' ? [] : [name];
  });
}

describe('.env.example', () => {
  it('existe en la raíz del repo', () => {
    expect(existsSync(file)).toBe(true);
  });

  it('declara exactamente las variables del esquema de entorno', () => {
    const inExample = declaredNames(readFileSync(file, 'utf8'));
    const inSchema = Object.keys(BaseEnvSchema.shape).sort();
    expect({
      faltanEnExample: inSchema.filter((n) => !inExample.includes(n)),
      sobranEnExample: inExample.filter((n) => !inSchema.includes(n)),
      duplicadas: inExample.filter((n, i) => inExample.indexOf(n) !== i),
    }).toEqual({ faltanEnExample: [], sobranEnExample: [], duplicadas: [] });
  });

  it('detecta secretas con valor (texto sintético, sin archivo)', () => {
    const sample = [
      'A_API_KEY=x1',
      'export B_TOKEN = "abc"',
      'C_SECRET=',
      "D_PASSWORD=''",
      'E_API_KEY= # comentario',
      'DATABASE_URL=postgres://u:p@h/db',
      '# F_API_KEY=comentada',
    ].join('\r\n');
    expect(secretNamesWithValue(sample)).toEqual(['A_API_KEY', 'B_TOKEN']);
  });

  it('las variables secretas no tienen valor (si falla, solo nombra la variable)', () => {
    expect(secretNamesWithValue(readFileSync(file, 'utf8'))).toEqual([]);
  });
});
