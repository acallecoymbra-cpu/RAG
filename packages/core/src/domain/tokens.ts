/**
 * Conteo APROXIMADO de tokens, compartido por el chunking y los embedders (ADR 0006).
 * 1 token por cada 3 caracteres (puntos de código): sobrestima respecto a los tokenizadores BPE
 * habituales (3,5-4,5 caracteres por token), que es el lado seguro para no superar límites.
 */
export const CHARS_PER_TOKEN = 3;

/** Tokens estimados de un texto. */
export function estimateTokens(text: string): number {
  if (text === '') return 0;
  return Math.ceil([...text].length / CHARS_PER_TOKEN);
}

/**
 * Texto que se usa para embeber y para la búsqueda léxica: el contexto (si lo hay) delante del
 * texto. El texto original se conserva aparte en `chunk.text` para citarlo tal cual.
 */
export function textForIndexing(chunk: {
  readonly text: string;
  readonly context?: string | undefined;
}): string {
  return chunk.context ? `${chunk.context}\n\n${chunk.text}` : chunk.text;
}
