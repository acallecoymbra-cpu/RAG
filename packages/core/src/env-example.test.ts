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
});
