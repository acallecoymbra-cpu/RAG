import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');
const read = (...p: string[]) => readFileSync(join(root, ...p), 'utf8');

/** Todas las referencias a la imagen pgvector/pgvector en un archivo. */
const pgvectorImages = (text: string) =>
  [...text.matchAll(/pgvector\/pgvector:(\S+)/g)].map((m) => m[1]);

describe('coherencia de versiones fijadas', () => {
  it('el CI usa la misma imagen de pgvector que docker-compose', () => {
    const compose = pgvectorImages(read('infra', 'docker-compose.yml'));
    const ci = pgvectorImages(read('.github', 'workflows', 'ci.yml'));
    expect(compose).toHaveLength(1);
    expect(ci.length).toBeGreaterThan(0);
    for (const tag of ci) expect(tag).toBe(compose[0]);
  });

  it('la imagen de pgvector está fijada a una versión concreta, nunca latest', () => {
    const [tag] = pgvectorImages(read('infra', 'docker-compose.yml'));
    expect(tag).toMatch(/^\d+\.\d+\.\d+-pg\d+/);
  });

  it('.nvmrc, engines y packageManager son coherentes', () => {
    const pkg = JSON.parse(read('package.json')) as {
      packageManager: string;
      engines: { node: string; pnpm: string };
    };
    const nvmrc = read('.nvmrc').trim();
    expect(pkg.engines.node).toContain(`>=${nvmrc}`);
    expect(pkg.packageManager).toBe(`pnpm@${pkg.engines.pnpm}`);
  });

  it('las dependencias externas están fijadas con versión exacta', () => {
    const manifests = [
      'package.json',
      ...['packages', 'apps'].flatMap((group) =>
        readdirSync(join(root, group)).map((name) => join(group, name, 'package.json')),
      ),
    ];
    expect(manifests.length).toBeGreaterThan(10);
    for (const m of manifests) {
      const pkg = JSON.parse(read(m)) as Record<string, Record<string, string> | undefined>;
      for (const field of ['dependencies', 'devDependencies']) {
        for (const [dep, version] of Object.entries(pkg[field] ?? {})) {
          if (version.startsWith('workspace:')) continue;
          expect(version, `${m} → ${dep}`).toMatch(/^\d+\.\d+\.\d+$/);
        }
      }
    }
  });
});
