import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Garantía de alcance (CLAUDE.md §6.4): `env-example.test.ts` solo puede leer `.env.example`.
 * Este test analiza su CÓDIGO FUENTE (no abre ningún archivo de entorno) y falla si aparece
 * cualquier otra ruta `.env*` o cualquier lectura distinta de la de `.env.example`.
 */
const guarded = readFileSync(join(import.meta.dirname, 'env-example.test.ts'), 'utf8');

describe('env-example.test.ts solo lee .env.example', () => {
  it('la única ruta de entorno que menciona es .env.example', () => {
    const mentions = [...guarded.matchAll(/\.env(?:\.[\w-]+)?\b/g)].map((m) => m[0]);
    expect(mentions.length).toBeGreaterThan(0);
    expect([...new Set(mentions)]).toEqual(['.env.example']);
  });

  it('la ruta se construye con un literal fijo, sin variables ni comodines', () => {
    expect(guarded).toMatch(
      /const file = join\(import\.meta\.dirname, '\.\.', '\.\.', '\.\.', '\.env\.example'\);/,
    );
    expect(guarded).not.toMatch(/process\.env|loadEnvFile|readdirSync|glob/);
  });

  it('solo lee el archivo de la constante `file`', () => {
    const reads = [...guarded.matchAll(/readFileSync\(([^,)]+)/g)].map((m) => m[1]);
    expect(reads.length).toBeGreaterThan(0);
    expect([...new Set(reads)]).toEqual(['file']);
    const fsImports = /import \{([^}]+)\} from 'node:fs'/.exec(guarded)?.[1];
    expect(fsImports?.split(',').map((s) => s.trim())).toEqual(['existsSync', 'readFileSync']);
  });

  it('el test no imprime el contenido: solo compara nombres de variables', () => {
    expect(guarded).not.toMatch(/console\.|process\.stdout/);
    // El contenido solo entra en las dos funciones que devuelven NOMBRES.
    const consumers = [...guarded.matchAll(/(\w+)\(readFileSync\(file, 'utf8'\)\)/g)].map(
      (m) => m[1],
    );
    expect([...new Set(consumers)].sort()).toEqual(['declaredNames', 'secretNamesWithValue']);
    expect(guarded.match(/readFileSync\(file/g)?.length).toBe(consumers.length);
    // La comprobación de valores devuelve el nombre, nunca el valor.
    expect(guarded).toMatch(/return value === '' \? \[\] : \[name\];/);
  });
});
