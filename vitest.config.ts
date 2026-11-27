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
const sharedResolve = { resolve: { alias: workspaceAliases } };

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts', 'apps/*/src/**/*.ts', 'tools/**/*.js'],
      exclude: ['**/*.test.ts', '**/*.test.js', '**/dist/**'],
      reporter: ['text-summary', 'json-summary', 'html'],
      reportsDirectory: 'coverage',
      thresholds: {
        // CLAUDE.md §5: 80 % en core, chunking y retrieval; 70 % en el resto.
        lines: 70,
        'packages/core/src/**': { lines: 80 },
        'packages/chunking/src/**': { lines: 80 },
        'packages/retrieval/src/**': { lines: 80 },
      },
    },
    projects: [
      {
        ...sharedResolve,
        test: {
          name: 'unit',
          include: SRC.map((g) => `${g}/*.test.{ts,js}`),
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
