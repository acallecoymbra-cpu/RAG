import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { defineConfig } from 'vitest/config';

/**
 * Los tests importan `@qakb/<x>` desde el código fuente TS (no hace falta compilar antes).
 * Se usa un alias exacto por paquete y no `resolve.conditions`, porque sustituir las condiciones
 * de Vite rompe la resolución de dependencias CommonJS como `pg` (ADR 0003).
 */
const workspaceAliases = ['packages', 'apps'].flatMap((group) =>
  readdirSync(join(import.meta.dirname, group))
    .filter((name) => existsSync(join(import.meta.dirname, group, name, 'src', 'index.ts')))
    .map((name) => ({
      find: new RegExp(`^@qakb/${name}$`),
      replacement: join(import.meta.dirname, group, name, 'src', 'index.ts'),
    })),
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
