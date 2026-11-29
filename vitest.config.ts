import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { defineConfig } from 'vitest/config';

/**
 * Los tests importan `@qakb/<x>` (y sus subrutas publicadas, como `@qakb/core/testing`) desde el
 * código fuente TS, sin compilar antes. Cada entrada de `exports` con la condición `@qakb/source`
 * genera un alias exacto. No se usa `resolve.conditions`, porque sustituir las condiciones de Vite
 * rompe la resolución de dependencias CommonJS como `pg` (ADR 0003).
 */
type Exports = Record<string, { '@qakb/source'?: string } | string>;

const workspaceAliases = ['packages', 'apps'].flatMap((group) =>
  readdirSync(join(import.meta.dirname, group)).flatMap((name) => {
    const dir = join(import.meta.dirname, group, name);
    const manifest = join(dir, 'package.json');
    if (!existsSync(manifest)) return [];
    const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as { name: string; exports?: Exports };
    return Object.entries(pkg.exports ?? {}).flatMap(([subpath, target]) => {
      const source = typeof target === 'object' ? target['@qakb/source'] : undefined;
      if (!source) return [];
      const specifier = subpath === '.' ? pkg.name : `${pkg.name}/${subpath.slice(2)}`;
      return [{ find: new RegExp(`^${specifier}$`), replacement: join(dir, source) }];
    });
  }),
);

const SRC = ['packages/*/src/**', 'apps/*/src/**', 'tools/**'];

/**
 * Cobertura (CLAUDE.md §5: 80 % de líneas en core, chunking y retrieval; 70 % en el resto).
 * - `pnpm test` (local y job verify): solo la suite unitaria; umbral global y de los paquetes con
 *   lógica pura.
 * - `pnpm test:coverage` (job de integración en CI): unitaria + integración en una sola ejecución,
 *   con el umbral de CADA paquete y app aplicado al resultado combinado (ADR 0008). Así cuenta el
 *   código que solo se ejecuta contra Postgres real (por ejemplo, @qakb/store).
 */
const combined = process.env['QAKB_COVERAGE_SCOPE'] === 'combined';
const STRICT = new Set(['core', 'chunking', 'retrieval']);
const unitThresholds = {
  lines: 70,
  'packages/core/src/**': { lines: 80 },
  'packages/chunking/src/**': { lines: 80 },
  'packages/retrieval/src/**': { lines: 80 },
};
const combinedThresholds = {
  lines: 70,
  ...Object.fromEntries(
    ['packages', 'apps'].flatMap((group) =>
      readdirSync(join(import.meta.dirname, group))
        .filter((name) => existsSync(join(import.meta.dirname, group, name, 'src')))
        .map((name) => [`${group}/${name}/src/**`, { lines: STRICT.has(name) ? 80 : 70 }]),
    ),
  ),
};
const sharedResolve = { resolve: { alias: workspaceAliases } };

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts', 'apps/*/src/**/*.ts', 'tools/**/*.js'],
      exclude: ['**/*.test.ts', '**/*.test.js', '**/dist/**'],
      reporter: ['text-summary', 'json-summary', 'html'],
      reportsDirectory: combined ? 'coverage-combined' : 'coverage',
      // En CI el informe combinado se publica también cuando algún test falla, para diagnosticar.
      reportOnFailure: combined,
      thresholds: combined ? combinedThresholds : unitThresholds,
    },
    projects: [
      {
        ...sharedResolve,
        test: {
          name: 'unit',
          include: SRC.map((g) => `${g}/*.test.{ts,js}`),
          // En la ejecución combinada los unitarios comparten CPU con el arranque de los
          // contenedores; los que recorren todo el corpus de demo-bank (<1 s en solitario) superaban
          // los 5 s por defecto. Solo se amplía el tiempo, no cambia ninguna aserción.
          ...(combined ? { testTimeout: 30_000 } : {}),
          exclude: ['**/*.int.test.ts', '**/*.live.test.ts', '**/node_modules/**', '**/dist/**'],
        },
      },
      {
        ...sharedResolve,
        test: {
          name: 'integration',
          include: SRC.map((g) => `${g}/*.int.test.ts`),
          testTimeout: 120_000,
          hookTimeout: 180_000,
        },
      },
      {
        ...sharedResolve,
        test: {
          name: 'live',
          include: SRC.map((g) => `${g}/*.live.test.ts`),
          testTimeout: 60_000,
        },
      },
    ],
  },
});
