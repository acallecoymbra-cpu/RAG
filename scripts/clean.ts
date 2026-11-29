/** `pnpm clean`: borra salidas de compilación y cobertura de forma multiplataforma. */
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const targets = [join(root, 'coverage'), join(root, 'coverage-combined')];
for (const group of ['packages', 'apps']) {
  for (const name of readdirSync(join(root, group))) targets.push(join(root, group, name, 'dist'));
}
for (const t of targets) rmSync(t, { recursive: true, force: true });
console.log(`clean: ${targets.length} rutas limpiadas.`);
