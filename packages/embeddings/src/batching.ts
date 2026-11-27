import { estimateTokens } from '@qakb/core';

/**
 * Agrupa textos en lotes que respetan el máximo de textos y de tokens (estimados) por petición.
 * Devuelve los índices originales de cada lote para reconstruir el orden.
 */
export function makeBatches(
  texts: readonly string[],
  limits: { maxTexts: number; maxTokens: number },
): number[][] {
  const batches: number[][] = [];
  let current: number[] = [];
  let tokens = 0;
  texts.forEach((text, i) => {
    const t = estimateTokens(text);
    if (
      current.length > 0 &&
      (current.length >= limits.maxTexts || tokens + t > limits.maxTokens)
    ) {
      batches.push(current);
      current = [];
      tokens = 0;
    }
    current.push(i);
    tokens += t;
  });
  if (current.length > 0) batches.push(current);
  return batches;
}
