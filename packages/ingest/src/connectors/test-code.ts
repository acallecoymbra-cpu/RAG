import { existsSync, globSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import type { ListOptions, RawSourceDocument, SourceConnector, SourceType } from '@qakb/core';
import ts from 'typescript';

export interface TestCodeConnectorOptions {
  readonly sourceId: string;
  readonly sourceType: SourceType;
  readonly root: string;
  readonly include: readonly string[];
}

/** Un test extraído de un archivo. */
export interface ExtractedTest {
  /** Títulos de los `describe` que lo contienen, de fuera hacia dentro. */
  readonly describePath: readonly string[];
  readonly name: string;
  /** Código completo de la llamada `test(...)`. */
  readonly code: string;
  /** Línea (desde 1) donde empieza. */
  readonly line: number;
  /** Etiquetas `@tag` del título o de `{ tag: [...] }`. */
  readonly tags: readonly string[];
}

const TEST_NAMES = new Set(['test', 'it']);
const DESCRIBE_NAMES = new Set(['describe']);
/** Modificadores admitidos: test.only, test.skip, test.fixme, test.describe.serial… */
const MODIFIERS = new Set([
  'only',
  'skip',
  'fixme',
  'fail',
  'slow',
  'serial',
  'parallel',
  'concurrent',
]);

/** Clasifica una llamada: `test`/`it`, `describe` (incluido `test.describe`) o nada. */
function callKind(expr: ts.Expression): 'test' | 'describe' | undefined {
  if (ts.isIdentifier(expr)) {
    if (TEST_NAMES.has(expr.text)) return 'test';
    if (DESCRIBE_NAMES.has(expr.text)) return 'describe';
    return undefined;
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const name = expr.name.text;
    if (name === 'describe') return 'describe';
    if (MODIFIERS.has(name)) return callKind(expr.expression);
  }
  return undefined;
}

/** Texto de un título literal (`'…'`, `"…"` o plantilla sin interpolaciones). */
function literalTitle(node: ts.Node | undefined): string | undefined {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return undefined;
}

function tagsOf(title: string, options: ts.Node | undefined): string[] {
  const tags = new Set(title.match(/@[\w-]+/g) ?? []);
  if (options && ts.isObjectLiteralExpression(options)) {
    for (const prop of options.properties) {
      if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name) || prop.name.text !== 'tag')
        continue;
      const init = prop.initializer;
      const values = ts.isArrayLiteralExpression(init) ? init.elements : [init];
      for (const v of values) {
        const t = literalTitle(v);
        if (t) tags.add(t);
      }
    }
  }
  return [...tags].sort();
}

/**
 * Extrae cada `test`/`it` de un archivo usando el AST del compilador de TypeScript (no regex):
 * respeta comentarios, cadenas con paréntesis y anidamiento de `describe`.
 */
export function extractTests(fileName: string, source: string): ExtractedTest[] {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const out: ExtractedTest[] = [];

  const visit = (node: ts.Node, describePath: readonly string[]): void => {
    if (ts.isCallExpression(node)) {
      const kind = callKind(node.expression);
      const title = literalTitle(node.arguments[0]);
      if (kind === 'describe' && title !== undefined) {
        for (const arg of node.arguments.slice(1)) visit(arg, [...describePath, title]);
        return;
      }
      if (kind === 'test' && title !== undefined) {
        const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
        const options = node.arguments.length > 2 ? node.arguments[1] : undefined;
        out.push({
          describePath,
          name: title,
          code: node.getText(file),
          line,
          tags: tagsOf(title, options),
        });
        return;
      }
    }
    ts.forEachChild(node, (child) => {
      visit(child, describePath);
    });
  };

  visit(file, []);
  return out;
}

/**
 * Conector de código de tests: un documento por test, con su `describe` como contexto.
 * `externalId` = `<ruta>::<describe> > <test>`. Si dos tests se llaman igual en el mismo
 * `describe`, el segundo lleva el sufijo `#2` (IDs estables y únicos).
 */
export class TestCodeConnector implements SourceConnector {
  readonly sourceId: string;
  readonly sourceType: SourceType;
  private readonly root: string;
  private readonly include: readonly string[];

  constructor(options: TestCodeConnectorOptions) {
    this.sourceId = options.sourceId;
    this.sourceType = options.sourceType;
    this.root = options.root;
    this.include = options.include;
  }

  files(): string[] {
    const found = new Set<string>();
    for (const pattern of this.include) {
      for (const file of globSync(pattern, { cwd: this.root }))
        found.add(file.split(sep).join('/'));
    }
    return [...found].sort();
  }

  async *list(options?: ListOptions): AsyncIterable<RawSourceDocument> {
    // Una carpeta inexistente NO es "fuente vacía": se reporta como error para que la indexación
    // no borre del índice todos los documentos de la fuente.
    if (!existsSync(this.root) || !statSync(this.root).isDirectory()) {
      options?.onError?.({
        location: relative(process.cwd(), this.root).split(sep).join('/') || '.',
        reason: 'la carpeta de la fuente no existe',
      });
      return;
    }
    for (const rel of this.files()) {
      options?.signal?.throwIfAborted();
      const location = relative(process.cwd(), join(this.root, rel)).split(sep).join('/');
      let tests: ExtractedTest[];
      try {
        tests = extractTests(rel, readFileSync(join(this.root, rel), 'utf8'));
      } catch (error) {
        options?.onError?.({
          location,
          reason: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (tests.length === 0) {
        options?.onError?.({ location, reason: 'no contiene ningún test' });
        continue;
      }
      const seen = new Map<string, number>();
      for (const t of tests) {
        const fullName = [...t.describePath, t.name].join(' > ');
        const count = (seen.get(fullName) ?? 0) + 1;
        seen.set(fullName, count);
        const externalId = `${rel}::${fullName}${count > 1 ? `#${count}` : ''}`;
        yield await Promise.resolve({
          externalId,
          location: `${location}:${t.line}`,
          title: fullName,
          text: t.code,
          metadata: { path: rel, line: t.line, describe: [...t.describePath], tags: [...t.tags] },
        });
      }
    }
  }
}
