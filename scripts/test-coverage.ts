/**
 * `pnpm test:coverage`: suites unitaria + integración en una sola ejecución de Vitest, con la
 * cobertura combinada y el umbral de cada paquete (vitest.config.ts, ADR 0008). Necesita Docker
 * (testcontainers). Se usa en el job de integración del CI; en local, `pnpm test` sigue siendo solo
 * unitario.
 */
import { spawnSync } from 'node:child_process';

const result = spawnSync(
  'pnpm',
  ['exec', 'vitest', 'run', '--project', 'unit', '--project', 'integration', '--coverage'],
  {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { ...process.env, QAKB_COVERAGE_SCOPE: 'combined' },
  },
);
process.exit(result.status ?? 1);
