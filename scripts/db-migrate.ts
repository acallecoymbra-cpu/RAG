/**
 * `pnpm db:migrate [up|down] [n]`: aplica las migraciones SQL de infra/migrations con node-pg-migrate.
 * Lee DATABASE_URL del entorno o, si existe, del archivo .env (sin imprimir su valor).
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { runner } from 'node-pg-migrate';

const root = join(import.meta.dirname, '..');
const envFile = join(root, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const databaseUrl = process.env['DATABASE_URL'];
if (!databaseUrl) {
  console.error(
    '✗ db:migrate: falta la variable DATABASE_URL.\n' +
      '  Defínela en el entorno o en .env (ver la sección "Variables de entorno" del README).',
  );
  process.exit(1);
}

const [directionArg = 'up', countArg] = process.argv.slice(2);
if (directionArg !== 'up' && directionArg !== 'down') {
  console.error(`✗ db:migrate: dirección inválida "${directionArg}". Usa "up" o "down".`);
  process.exit(1);
}
const count = countArg === undefined ? (directionArg === 'up' ? Infinity : 1) : Number(countArg);

try {
  const applied = await runner({
    databaseUrl,
    dir: join(root, 'infra', 'migrations'),
    migrationsTable: 'pgmigrations',
    direction: directionArg,
    count,
    checkOrder: true,
    log: (msg: string) => console.log(msg),
  });
  console.log(`✓ db:migrate ${directionArg}: ${applied.length} migraciones aplicadas.`);
} catch (error) {
  console.error('✗ db:migrate falló:', error instanceof Error ? error.message : error);
  process.exit(1);
}
