/**
 * Conteo APROXIMADO de tokens (ADR 0006).
 *
 * No hay un tokenizador oficial de Voyage para JavaScript verificado, y el de Anthropic solo existe
 * como endpoint (`count_tokens`). Se usa una estimación conservadora: 1 token por cada 3 caracteres
 * (puntos de código). Los tokenizadores BPE suelen dar entre 3,5 y 4,5 caracteres por token en
 * español e inglés, así que la estimación tiende a SOBRESTIMAR, que es el lado seguro: un fragmento
 * estimado bajo el límite no lo superará en la práctica.
 *
 * Además, los chunkers usan solo el 90 % del máximo configurado (`tokenBudget`).
 */
export const CHARS_PER_TOKEN = 3;
export const TOKEN_SAFETY_MARGIN = 0.9;

/** Tokens estimados de un texto. */
export function estimateTokens(text: string): number {
  if (text === '') return 0;
  return Math.ceil([...text].length / CHARS_PER_TOKEN);
}

/** Presupuesto efectivo de tokens para un máximo configurado (con margen de seguridad). */
export function tokenBudget(maxTokens: number): number {
  return Math.max(1, Math.floor(maxTokens * TOKEN_SAFETY_MARGIN));
}

/** Máximo de caracteres que caben en un número de tokens según la estimación. */
export function charsForTokens(tokens: number): number {
  return tokens * CHARS_PER_TOKEN;
}

/**
 * Recorta un texto para que no supere `maxTokens` estimados, cortando en el último espacio y
 * añadiendo «…». Devuelve el texto intacto si ya cabe.
 */
export function clampToTokens(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text;
  const chars = [...text].slice(0, charsForTokens(maxTokens) - 1).join('');
  const cut = chars.lastIndexOf(' ');
  return `${(cut > chars.length / 2 ? chars.slice(0, cut) : chars).trimEnd()}…`;
}
