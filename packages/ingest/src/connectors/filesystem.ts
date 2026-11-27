import { existsSync, globSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, relative, sep } from 'node:path';

import type {
  ListOptions,
  RawSourceDocument,
  SourceConnector,
  SourceItemError,
  SourceType,
} from '@qakb/core';
import { YAMLParseError, parse as parseYaml } from 'yaml';
import * as z from 'zod';

export interface FieldMapping {
  readonly externalId: string;
  readonly title: string;
  /** JSON/YAML: campo con el texto. Si se omite, el texto es el archivo completo. */
  readonly body?: string;
}

export interface FileSystemConnectorOptions {
  readonly sourceId: string;
  readonly sourceType: SourceType;
  /** Carpeta raíz de la fuente (absoluta o relativa al directorio actual). */
  readonly root: string;
  readonly include: readonly string[];
  readonly fields?: FieldMapping;
}

type MetadataValue = string | number | boolean | readonly string[];

/** Valor de front-matter admitido como metadato: escalar o lista de escalares. */
const MetadataValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.union([z.string(), z.number(), z.boolean()])),
  z.date(),
]);

/** Front-matter o raíz de un JSON/YAML: un objeto. */
const RecordSchema = z.record(z.string(), z.unknown());

/**
 * Parsea YAML o JSON sin que el motivo del error incluya el contenido del archivo: los mensajes de
 * `yaml` y de `JSON.parse` citan fragmentos del texto, que podrían contener PII sin enmascarar.
 */
function safeParse(kind: 'yaml' | 'json' | 'front-matter', text: string): unknown {
  try {
    return kind === 'json' ? JSON.parse(text) : parseYaml(text);
  } catch (error) {
    if (error instanceof YAMLParseError) {
      const pos = error.linePos?.[0];
      const where = pos ? `línea ${pos.line}, columna ${pos.col}` : 'posición desconocida';
      throw new Error(
        `${kind === 'front-matter' ? 'front-matter' : 'YAML'} inválido (${where}: ${error.code})`,
        {
          cause: error,
        },
      );
    }
    throw new Error(`${kind === 'json' ? 'JSON' : 'YAML'} inválido`, { cause: error });
  }
}

const FRONT_MATTER = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/** Separa el front-matter YAML de un Markdown. */
export function splitFrontMatter(raw: string): { data: Record<string, unknown>; body: string } {
  const match = FRONT_MATTER.exec(raw);
  if (!match) return { data: {}, body: raw };
  const parsed: unknown = safeParse('front-matter', match[1] ?? '') ?? {};
  const result = RecordSchema.safeParse(parsed);
  if (!result.success) throw new Error('el front-matter debe ser un objeto YAML (clave: valor)');
  return { data: result.data, body: raw.slice(match[0].length) };
}

function toMetadata(
  data: Record<string, unknown>,
  skip: ReadonlySet<string>,
): Record<string, MetadataValue> {
  const out: Record<string, MetadataValue> = {};
  for (const [key, value] of Object.entries(data)) {
    if (skip.has(key) || value === null || value === undefined) continue;
    const parsed = MetadataValueSchema.safeParse(value);
    if (!parsed.success) continue; // objetos anidados: no son filtrables, se omiten
    const v = parsed.data;
    if (v instanceof Date) out[key] = v.toISOString().slice(0, 10);
    else if (Array.isArray(v)) out[key] = v.map(String);
    else out[key] = v;
  }
  return out;
}

const firstHeading = (body: string) => /^#{1,6}\s+(.+)$/m.exec(body)?.[1]?.trim();

/**
 * Conector de archivos: Markdown con front-matter (`.md`), JSON (`.json`) y YAML (`.yaml`, `.yml`).
 *
 * - `externalId`: el campo configurado (por defecto `id`) o, si falta, la ruta relativa con `/`.
 * - `title`: el campo configurado (por defecto `title`), el primer encabezado o el nombre del archivo.
 * - El resto de campos escalares del front-matter van a `metadata`.
 * - Orden estable (rutas ordenadas). Un archivo que no se puede leer o parsear se reporta por
 *   `onError` y la lectura continúa.
 */
export class FileSystemConnector implements SourceConnector {
  readonly sourceId: string;
  readonly sourceType: SourceType;
  private readonly root: string;
  private readonly include: readonly string[];
  private readonly fields: FieldMapping;

  constructor(options: FileSystemConnectorOptions) {
    this.sourceId = options.sourceId;
    this.sourceType = options.sourceType;
    this.root = options.root;
    this.include = options.include;
    this.fields = options.fields ?? { externalId: 'id', title: 'title' };
  }

  /** Rutas relativas (con `/`) de los archivos que cumplen `include`, ordenadas. */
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
      try {
        yield await Promise.resolve(this.read(rel, location));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const item: SourceItemError = { location, reason };
        options?.onError?.(item);
      }
    }
  }

  private read(rel: string, location: string): RawSourceDocument {
    const raw = readFileSync(join(this.root, rel), 'utf8');
    const ext = extname(rel).toLowerCase();
    let data: Record<string, unknown>;
    let body: string;

    if (ext === '.md' || ext === '.markdown') {
      ({ data, body } = splitFrontMatter(raw));
    } else if (ext === '.json' || ext === '.yaml' || ext === '.yml') {
      const parsed: unknown =
        ext === '.json' ? safeParse('json', raw.replace(/^\uFEFF/, '')) : safeParse('yaml', raw);
      const record = RecordSchema.safeParse(parsed);
      data = record.success ? record.data : {};
      const bodyField = this.fields.body;
      if (bodyField !== undefined) {
        const value = data[bodyField];
        if (typeof value !== 'string') throw new Error(`falta el campo de texto '${bodyField}'`);
        body = value;
      } else {
        body = raw;
      }
    } else {
      throw new Error(`extensión no soportada: '${ext || '(sin extensión)'}'`);
    }

    const idValue = data[this.fields.externalId];
    if (idValue !== undefined && typeof idValue !== 'string' && typeof idValue !== 'number') {
      throw new Error(`el campo '${this.fields.externalId}' debe ser texto o número`);
    }
    const titleValue = data[this.fields.title];
    if (titleValue !== undefined && typeof titleValue !== 'string') {
      throw new Error(`el campo '${this.fields.title}' debe ser texto`);
    }
    const externalId = idValue !== undefined ? String(idValue) : rel;
    const title = titleValue ?? firstHeading(body) ?? basename(rel, ext);
    if (body.trim() === '') throw new Error('el documento no tiene texto');

    const skip = new Set([
      this.fields.externalId,
      this.fields.title,
      ...(this.fields.body ? [this.fields.body] : []),
    ]);
    const metadata = { ...toMetadata(data, skip), path: rel };
    return { externalId, location, title, text: body, metadata };
  }
}
