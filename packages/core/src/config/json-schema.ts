import * as z from 'zod';

import { ProjectConfigSchema } from './project.js';

/** Ruta del JSON Schema versionado, relativa a la raíz del repo. */
export const PROJECT_JSON_SCHEMA_PATH = 'projects/_schema/project.schema.json';

/**
 * JSON Schema (draft 2020-12) de `project.yaml`, generado con la utilidad oficial de zod 4.
 *
 * Se usa `io: 'input'` porque describe lo que una persona ESCRIBE: los campos con valor por
 * defecto son opcionales. Las reglas entre campos y por perfil (`checkProjectRules`) no son
 * representables en JSON Schema y solo las aplica el cargador.
 */
export function projectJsonSchema(): Record<string, unknown> {
  return {
    ...z.toJSONSchema(ProjectConfigSchema, { io: 'input', target: 'draft-2020-12' }),
    $id: 'https://github.com/acallecoymbra-cpu/RAG/projects/_schema/project.schema.json',
  };
}

/** Texto exacto del archivo versionado (JSON con 2 espacios y salto de línea final). */
export function projectJsonSchemaText(): string {
  return `${JSON.stringify(projectJsonSchema(), null, 2)}\n`;
}
