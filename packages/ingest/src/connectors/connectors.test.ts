import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { RawSourceDocument, SourceItemError } from '@qakb/core';
import { afterAll, describe, expect, it } from 'vitest';

import { FileSystemConnector, splitFrontMatter } from './filesystem.js';
import { TestCodeConnector, extractTests } from './test-code.js';

const root = mkdtempSync(join(tmpdir(), 'qakb-connectors-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function put(rel: string, content: string): void {
  const path = join(root, rel);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

async function collect(
  connector: FileSystemConnector | TestCodeConnector,
): Promise<{ docs: RawSourceDocument[]; errors: SourceItemError[] }> {
  const docs: RawSourceDocument[] = [];
  const errors: SourceItemError[] = [];
  for await (const d of connector.list({ onError: (e) => errors.push(e) })) docs.push(d);
  return { docs, errors };
}

describe('splitFrontMatter', () => {
  it('separa el YAML del cuerpo y tolera BOM y CRLF', () => {
    const bom = String.fromCharCode(0xfeff);
    const { data, body } = splitFrontMatter(
      `${bom}---\r\nid: TC-45\r\ntags: [a, b]\r\n---\r\n# Hola\r\n`,
    );
    expect(data).toEqual({ id: 'TC-45', tags: ['a', 'b'] });
    expect(body).toBe('# Hola\r\n');
  });

  it('sin front-matter devuelve el texto completo', () => {
    expect(splitFrontMatter('# Solo cuerpo')).toEqual({ data: {}, body: '# Solo cuerpo' });
  });

  it('rechaza un front-matter que no es un objeto', () => {
    expect(() => splitFrontMatter('---\n- a\n- b\n---\ntexto')).toThrowError(/objeto YAML/);
  });
});

describe('FileSystemConnector', () => {
  put(
    'md/a.md',
    '---\nid: US-1\ntitle: Acceso\nstatus: active\nupdated: 2026-03-01\nnested: { x: 1 }\ntags: [auth, 2]\n---\n\nComo cliente…\n',
  );
  put('md/sub/b.md', '# Sin front-matter\n\nTexto.\n');
  put('md/c.md', '---\nid: [mal]\n---\ntexto\n');
  put('md/d.md', '---\nid: US-4\n---\n   \n');
  put('md/e.md', '---\nid: US-5\ntitle: [no, es, texto]\n---\ncuerpo\n');
  put('md/roto.md', '---\nid: US-6\ntitle: "sin cerrar\n---\ncuerpo\n');
  put('md/notas.txt', 'ignorado por include');
  put('api/spec.yaml', 'x-id: API-1\nx-title: Spec\nopenapi: 3.1.0\n');
  put('api/spec.json', '{ "x-id": "API-2", "description": "texto json" }');
  put('api/body.json', '{ "x-id": "API-3", "text": "solo este campo" }');
  put('api/rara.toml', 'a = 1');
  put('api/rota.json', '{ "x-id": "API-9", "email": "ana@example.com", ');

  it('lee Markdown con front-matter, en orden estable, y reporta los archivos rotos sin parar', async () => {
    const connector = new FileSystemConnector({
      sourceId: 'stories',
      sourceType: 'user_story',
      root: join(root, 'md'),
      include: ['**/*.md'],
    });
    expect(connector.files()).toEqual(['a.md', 'c.md', 'd.md', 'e.md', 'roto.md', 'sub/b.md']);
    const { docs, errors } = await collect(connector);

    expect(docs.map((d) => d.externalId)).toEqual(['US-1', 'sub/b.md']);
    expect(docs[0]).toMatchObject({
      title: 'Acceso',
      text: '\nComo cliente…\n',
      metadata: { status: 'active', updated: '2026-03-01', tags: ['auth', '2'], path: 'a.md' },
    });
    expect(docs[0]?.metadata).not.toHaveProperty('nested');
    expect(docs[1]?.title).toBe('Sin front-matter');
    expect(errors.map((e) => [e.location.split('/').pop(), e.reason])).toEqual([
      ['c.md', "el campo 'id' debe ser texto o número"],
      ['d.md', 'el documento no tiene texto'],
      ['e.md', "el campo 'title' debe ser texto"],
      ['roto.md', 'front-matter inválido (línea 2, columna 19: MISSING_CHAR)'],
    ]);
  });

  it('lee JSON y YAML con mapeo de campos y campo de texto opcional', async () => {
    const all = new FileSystemConnector({
      sourceId: 'api',
      sourceType: 'api_spec',
      root: join(root, 'api'),
      include: ['spec.*', '*.toml', 'rota.json'],
      fields: { externalId: 'x-id', title: 'x-title' },
    });
    const { docs, errors } = await collect(all);
    expect(docs.map((d) => [d.externalId, d.title])).toEqual([
      ['API-2', 'spec'],
      ['API-1', 'Spec'],
    ]);
    expect(docs[1]?.text).toContain('openapi: 3.1.0');
    expect(errors).toEqual([
      { location: expect.stringMatching(/rara\.toml$/), reason: "extensión no soportada: '.toml'" },
      { location: expect.stringMatching(/rota\.json$/), reason: 'JSON inválido' },
    ]);
    // El motivo nunca repite el contenido del archivo (podría ser PII sin enmascarar).
    expect(JSON.stringify(errors)).not.toContain('ana@example.com');

    const withBody = new FileSystemConnector({
      sourceId: 'api',
      sourceType: 'api_spec',
      root: join(root, 'api'),
      include: ['body.json', 'spec.json'],
      fields: { externalId: 'x-id', title: 'x-title', body: 'text' },
    });
    const result = await collect(withBody);
    expect(result.docs.map((d) => d.text)).toEqual(['solo este campo']);
    expect(result.errors.map((e) => e.reason)).toEqual(["falta el campo de texto 'text'"]);
  });
});

describe('carpeta de la fuente inexistente (regresión)', () => {
  it('se reporta como error y no como fuente vacía, en ambos conectores', async () => {
    const missing = join(root, 'no-existe');
    const fs = await collect(
      new FileSystemConnector({
        sourceId: 's',
        sourceType: 'bug',
        root: missing,
        include: ['**/*.md'],
      }),
    );
    const tc = await collect(
      new TestCodeConnector({
        sourceId: 't',
        sourceType: 'test_code',
        root: missing,
        include: ['**/*.ts'],
      }),
    );
    for (const r of [fs, tc]) {
      expect(r.docs).toEqual([]);
      expect(r.errors).toEqual([
        {
          location: expect.stringMatching(/no-existe$/),
          reason: 'la carpeta de la fuente no existe',
        },
      ]);
    }
  });
});

describe('extractTests (AST de TypeScript)', () => {
  const source = `
import { test, expect } from '@playwright/test';
// test('en un comentario', () => {})
const s = "test('en una cadena', () => {})";
test.describe('Transferencias', () => {
  test('TC-45 exitosa @smoke', async ({ page }) => {
    await page.goto('/x'); // paréntesis ( sin cerrar en un comentario
  });
  test.describe.serial('Doble clic', () => {
    test.only('TC-31 un clic', { tag: ['@regression', '@bug'] }, async () => {});
  });
  it.skip(\`plantilla sin interpolar\`, () => {});
  test(\`con \${'interpolación'}\`, () => {});
});
describe('Vitest style', () => { it('anidado', () => {}); });
`;

  it('extrae cada test con su ruta de describe, línea y etiquetas', () => {
    const tests = extractTests('a.spec.ts', source);
    expect(tests.map((t) => [[...t.describePath, t.name].join(' > '), t.line, t.tags])).toEqual([
      ['Transferencias > TC-45 exitosa @smoke', 6, ['@smoke']],
      ['Transferencias > Doble clic > TC-31 un clic', 10, ['@bug', '@regression']],
      ['Transferencias > plantilla sin interpolar', 12, []],
      ['Vitest style > anidado', 15, []],
    ]);
    expect(tests[0]?.code.startsWith("test('TC-45 exitosa @smoke'")).toBe(true);
    expect(tests[0]?.code).toContain("await page.goto('/x');");
  });

  it('el conector crea un documento por test con IDs estables y únicos', async () => {
    put('tests/a.spec.ts', source);
    put('tests/dup.spec.ts', "test('mismo', () => {});\ntest('mismo', () => {});\n");
    put('tests/vacio.spec.ts', 'export const x = 1;\n');
    const connector = new TestCodeConnector({
      sourceId: 'e2e',
      sourceType: 'test_code',
      root: join(root, 'tests'),
      include: ['**/*.spec.ts'],
    });
    const { docs, errors } = await collect(connector);
    expect(docs.map((d) => d.externalId)).toEqual([
      'a.spec.ts::Transferencias > TC-45 exitosa @smoke',
      'a.spec.ts::Transferencias > Doble clic > TC-31 un clic',
      'a.spec.ts::Transferencias > plantilla sin interpolar',
      'a.spec.ts::Vitest style > anidado',
      'dup.spec.ts::mismo',
      'dup.spec.ts::mismo#2',
    ]);
    expect(docs[1]?.metadata).toMatchObject({
      path: 'a.spec.ts',
      line: 10,
      describe: ['Transferencias', 'Doble clic'],
      tags: ['@bug', '@regression'],
    });
    expect(docs[1]?.location).toMatch(/a\.spec\.ts:10$/);
    expect(errors.map((e) => e.reason)).toEqual(['no contiene ningún test']);
  });
});
