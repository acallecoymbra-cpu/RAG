// @ts-check
import eslint from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

import qakb from './tools/eslint-rules/import-boundaries.js';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/coverage/**',
      '**/coverage-combined/**',
      '**/node_modules/**',
      'reports/**',
      'files/**',
      'tools/eslint-rules/fixtures/**',
      // Corpus de proyectos: son DATOS (incluye código de ejemplo con ruido intencionado).
      'projects/*/corpus/**',
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.strict,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      // CLAUDE.md §5: sin `any`; si es inevitable, comentario "// justificación:" y disable explícito.
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/ban-ts-comment': [
        'error',
        { 'ts-ignore': true, 'ts-expect-error': 'allow-with-description' },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': ['error', { allow: ['error', 'warn'] }],
    },
  },
  {
    files: ['packages/**', 'apps/**'],
    plugins: { qakb },
    rules: { 'qakb/import-boundaries': 'error' },
  },
  {
    // Scripts de mantenimiento y la CLI escriben en consola a propósito.
    files: ['scripts/**', 'apps/cli/src/**'],
    rules: { 'no-console': 'off' },
  },
  prettier,
);
