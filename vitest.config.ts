import { defineConfig } from 'vitest/config';

/** Condición de exports que apunta al código fuente TS (los tests no necesitan compilar antes). */
const SOURCE_CONDITION = '@qakb/source';

const SRC = ['packages/*/src/**', 'apps/*/src/**', 'tools/**'];
const sharedResolve = {
  resolve: { conditions: [SOURCE_CONDITION, 'node', 'import', 'default'] },
  ssr: { resolve: { conditions: [SOURCE_CONDITION, 'node', 'import', 'default'] } },
};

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
