/**
 * `pnpm schema:generate`: escribe projects/_schema/project.schema.json a partir del esquema zod de
 * project.yaml (z.toJSONSchema, utilidad oficial de zod 4). Usa core compilado (dist), por eso el
 * script compila antes. Un test falla si el archivo versionado no coincide con el generado.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { PROJECT_JSON_SCHEMA_PATH, projectJsonSchemaText } from '../packages/core/dist/index.js';

const target = join(import.meta.dirname, '..', PROJECT_JSON_SCHEMA_PATH);
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, projectJsonSchemaText(), 'utf8');
console.log(`✓ schema:generate: ${PROJECT_JSON_SCHEMA_PATH} actualizado.`);
