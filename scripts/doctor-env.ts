/**
 * `pnpm doctor:env`: comprueba que Node y pnpm coinciden con las versiones fijadas en el repo
 * (.nvmrc, engines y packageManager). Sale con código 1 y un mensaje claro si no coinciden.
 * Se ejecuta con Node 24 sin compilar (type stripping nativo).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');

interface RootPackageJson {
  packageManager?: string;
  engines?: { node?: string; pnpm?: string };
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as RootPackageJson;
const expectedNode = readFileSync(join(root, '.nvmrc'), 'utf8').trim().replace(/^v/, '');
const expectedPnpm = pkg.packageManager?.match(/^pnpm@(\d+\.\d+\.\d+)/)?.[1];

/** Versión de pnpm en uso: primero la del agente que lanzó el script, si no la del binario. */
function currentPnpm(): string | undefined {
  const fromAgent = process.env['npm_config_user_agent']?.match(/pnpm\/(\d+\.\d+\.\d+)/)?.[1];
  if (fromAgent) return fromAgent;
  try {
    return execFileSync('pnpm', ['--version'], {
      encoding: 'utf8',
      shell: process.platform === 'win32',
    }).trim();
  } catch {
    return undefined;
  }
}

const problems: string[] = [];
const actualNode = process.versions.node;
if (actualNode !== expectedNode) {
  problems.push(
    `Node ${actualNode} en uso, pero el repo fija ${expectedNode} (.nvmrc).\n` +
      `    Windows (nvm-windows): nvm install ${expectedNode} && nvm use ${expectedNode}\n` +
      `    Linux/macOS (fnm):     fnm use --install-if-missing`,
  );
}

const actualPnpm = currentPnpm();
if (!expectedPnpm) {
  problems.push('package.json no tiene "packageManager": "pnpm@x.y.z".');
} else if (actualPnpm !== expectedPnpm) {
  problems.push(
    `pnpm ${actualPnpm ?? '(no encontrado)'} en uso, pero el repo fija ${expectedPnpm} (packageManager).\n` +
      `    corepack enable pnpm && corepack prepare pnpm@${expectedPnpm} --activate`,
  );
}

if (problems.length > 0) {
  console.error('✗ doctor:env: el entorno no coincide con las versiones fijadas:\n');
  for (const p of problems) console.error(`  - ${p}\n`);
  process.exit(1);
}
console.log(`✓ doctor:env: Node ${actualNode} y pnpm ${actualPnpm} coinciden con lo fijado.`);
