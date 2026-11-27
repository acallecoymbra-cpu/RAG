import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * CLAUDE.md §2.2: el núcleo depende de interfaces, nunca de SDKs concretos.
 * `@qakb/core` solo puede depender de librerías de validación, logging y parseo, y de Node.
 */
const ALLOWED_PACKAGES = ['pino', 'yaml', 'zod'];

const coreDir = join(import.meta.dirname, '..');
const srcDir = join(coreDir, 'src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

/** Especificadores de import/export de un archivo (estático y dinámico). */
function specifiers(code: string): string[] {
  const out: string[] = [];
  for (const m of code.matchAll(/\b(?:import|export)\b[^'"]*?\bfrom\s*['"]([^'"]+)['"]/g)) {
    if (m[1]) out.push(m[1]);
  }
  for (const m of code.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) if (m[1]) out.push(m[1]);
  for (const m of code.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) if (m[1]) out.push(m[1]);
  return out;
}

describe('@qakb/core no depende de SDKs externos', () => {
  it('solo declara dependencias permitidas', () => {
    const pkg = JSON.parse(readFileSync(join(coreDir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual(ALLOWED_PACKAGES);
    expect(pkg.peerDependencies).toBeUndefined();
  });

  it('su código solo importa node:*, rutas relativas y dependencias permitidas', () => {
    const files = sourceFiles(srcDir);
    expect(files.length).toBeGreaterThan(5);
    const violations = files.flatMap((file) =>
      specifiers(readFileSync(file, 'utf8'))
        .filter(
          (s) =>
            !s.startsWith('node:') &&
            !s.startsWith('./') &&
            !s.startsWith('../') &&
            !ALLOWED_PACKAGES.includes(s),
        )
        .map((s) => `${relative(coreDir, file)} → ${s}`),
    );
    expect(violations).toEqual([]);
  });

  it('el detector de imports reconoce todas las formas', () => {
    const code = [
      "import a from 'x1';",
      "import { type B } from 'x2';",
      "export * from 'x3';",
      "const c = await import('x4');",
      "import 'x5';",
    ].join('\n');
    expect(specifiers(code).sort()).toEqual(['x1', 'x2', 'x3', 'x4', 'x5']);
  });
});
