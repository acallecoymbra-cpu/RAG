import { InvalidArgumentError } from '../errors.js';

/**
 * Identificadores de QA referenciados en un texto (TC-45, US-8, «Bug #231»…), en su forma canónica.
 *
 * Es la ÚNICA definición de "qué es un ID" (project.yaml `ids.patterns`): la usan el enmascarado de
 * PII (para no tocar los IDs), la indexación (columna `chunks.ref_ids`) y la consulta (búsqueda
 * exacta por ID). Así un ID se reconoce igual al indexar y al buscar.
 */
export interface IdPattern {
  /** Expresión regular (flags `gu`) que reconoce el ID. */
  readonly pattern: string;
  /**
   * Forma canónica, con referencias a grupos (`$1`). Por ejemplo, `#(\d+)` → `BUG-$1` hace que
   * «#231» y «BUG-231» sean el mismo ID. Sin ella, el texto coincidente es la forma canónica.
   */
  readonly canonical?: string | undefined;
}

/** Versión del algoritmo de extracción: entra en `pipelineVersion` (cambiarla reprocesa). */
export const REF_IDS_VERSION = 'refids-v1';

/**
 * Puntuación de la búsqueda por ID: un fragmento del documento cuyo `externalId` es uno de los IDs
 * buscados suma este bonus; cada ID buscado que menciona suma 1. Así el propio documento va antes que
 * quien lo menciona. La aplican todos los adaptadores de `VectorStore`.
 */
export const ID_OWN_BONUS = 10;

/** Máximo de IDs extraídos de una consulta: una consulta con cientos de IDs no es una búsqueda por ID. */
export const MAX_QUERY_IDS = 20;

export interface IdExtractor {
  /** IDs canónicos del texto, sin duplicados y ordenados. */
  extract(text: string): string[];
}

export function createIdExtractor(patterns: readonly IdPattern[]): IdExtractor {
  const compiled = patterns.map((p) => {
    try {
      return { re: new RegExp(p.pattern, 'gu'), single: new RegExp(p.pattern, 'u'), ...p };
    } catch {
      throw new InvalidArgumentError(`ids.patterns: expresión regular inválida '${p.pattern}'`);
    }
  });
  return {
    extract(text: string): string[] {
      const found = new Set<string>();
      for (const { re, single, canonical } of compiled) {
        for (const m of text.matchAll(re)) {
          if (m[0] === '') continue;
          found.add(canonical === undefined ? m[0] : m[0].replace(single, canonical));
        }
      }
      return [...found].sort();
    },
  };
}

/**
 * IDs que referencia un fragmento: el `externalId` de su documento (canonizado si coincide con un
 * patrón, y tal cual en cualquier caso) más los que aparecen en su texto y en los metadatos de texto
 * del documento (`related: [TC-45]`, `story: US-8`).
 */
export function chunkRefIds(
  extractor: IdExtractor,
  externalId: string,
  texts: readonly string[],
): string[] {
  const ids = new Set<string>([externalId, ...extractor.extract(externalId)]);
  for (const t of texts) for (const id of extractor.extract(t)) ids.add(id);
  return [...ids].sort();
}
