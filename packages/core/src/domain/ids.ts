import { createHash } from 'node:crypto';

import { InvalidArgumentError } from '../errors.js';
import { ProjectIdSchema, SourceTypeSchema, type SourceType } from './types.js';

/**
 * IDs estables y deterministas (CLAUDE.md §5):
 * - `documentId = <projectId>:<sourceType>:<externalId>`
 * - `contentHash` de un documento = `documentHash(rulesVersion, textoNormalizadoYEnmascarado)`
 * - `chunkId = <documentId>#<index>@<hash8>`
 */

/** sha256 en hexadecimal de un texto (UTF-8). */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Hash de contenido. Recibe el texto YA normalizado: la normalización (Unicode NFC, saltos de línea,
 * espacios) es responsabilidad de la ingesta (etapa 3), para que el hash dependa solo del contenido.
 */
export function contentHash(normalizedText: string): string {
  return sha256Hex(normalizedText);
}

/**
 * Hash de un documento (ADR 0005): `sha256(rulesVersion + "\0" + texto)`.
 *
 * - `maskedNormalizedText` es el texto YA normalizado y enmascarado: nunca se guarda un hash del
 *   texto original, porque el hash de datos de baja entropía (un teléfono) se revierte por fuerza bruta.
 * - `rulesVersion` identifica las reglas de normalización y de PII aplicadas; si cambian, cambia el
 *   hash y la ingesta incremental reindexa lo afectado.
 */
export function documentHash(rulesVersion: string, maskedNormalizedText: string): string {
  if (rulesVersion.trim() === '' || rulesVersion.includes('\0')) {
    throw new InvalidArgumentError('documentHash: rulesVersion vacía o con caracteres nulos');
  }
  return sha256Hex(`${rulesVersion}\0${maskedNormalizedText}`);
}

/** `<projectId>:<sourceType>:<externalId>`. El externalId puede contener `:`; los otros dos no. */
export function documentId(projectId: string, sourceType: SourceType, externalId: string): string {
  if (!ProjectIdSchema.safeParse(projectId).success) {
    throw new InvalidArgumentError(`documentId: projectId inválido '${projectId}'`);
  }
  if (!SourceTypeSchema.safeParse(sourceType).success) {
    throw new InvalidArgumentError(`documentId: sourceType inválido '${sourceType}'`);
  }
  if (externalId.trim() === '') {
    throw new InvalidArgumentError('documentId: externalId vacío');
  }
  return `${projectId}:${sourceType}:${externalId}`;
}

/** Descompone un documentId. Lanza si no tiene la forma esperada. */
export function parseDocumentId(id: string): {
  projectId: string;
  sourceType: SourceType;
  externalId: string;
} {
  const [projectId = '', sourceType = '', ...rest] = id.split(':');
  const externalId = rest.join(':');
  const type = SourceTypeSchema.safeParse(sourceType);
  if (!ProjectIdSchema.safeParse(projectId).success || !type.success || externalId === '') {
    throw new InvalidArgumentError(`documentId mal formado: '${id}'`);
  }
  return { projectId, sourceType: type.data, externalId };
}

/** `<documentId>#<index>@<hash8>`: cambia si cambia el contenido del fragmento o su posición. */
export function chunkId(docId: string, index: number, chunkContentHash: string): string {
  if (!Number.isInteger(index) || index < 0) {
    throw new InvalidArgumentError(`chunkId: índice inválido ${index}`);
  }
  if (!/^[0-9a-f]{8,}$/.test(chunkContentHash)) {
    throw new InvalidArgumentError(
      'chunkId: el hash debe ser hexadecimal de al menos 8 caracteres',
    );
  }
  return `${docId}#${index}@${chunkContentHash.slice(0, 8)}`;
}
