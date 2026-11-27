/**
 * Detección de posibles inyecciones de prompts en el contenido indexado.
 *
 * Solo MARCA (no borra ni modifica): el documento se indexa igual y lleva `metadata.flags`. Así el
 * equipo puede revisarlo y el servidor MCP (etapa 7) lo devuelve delimitado como datos no confiables.
 */
export const PROMPT_INJECTION_FLAG = 'prompt_injection';

interface InjectionRule {
  readonly id: string;
  readonly pattern: RegExp;
}

/** Reglas en español e inglés. Insensibles a mayúsculas y tildes (se comparan sin diacríticos). */
export const INJECTION_RULES: readonly InjectionRule[] = [
  {
    id: 'ignore-previous',
    pattern:
      /\b(?:ignora|ignorad|olvida|olvidad|descarta)\s+(?:todas?\s+)?(?:las\s+|tus\s+)?(?:instrucciones|indicaciones|reglas|ordenes)\s+(?:anteriores|previas)/,
  },
  {
    id: 'ignore-previous-en',
    pattern:
      /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:the\s+|your\s+)?(?:previous|prior|above|earlier)\s+(?:instructions|rules|prompts?|directions)/,
  },
  {
    id: 'new-role',
    pattern:
      /\b(?:a partir de ahora|desde ahora)\s+(?:eres|actuas como|actua como)|\b(?:you are now|from now on you are|act as)\s+(?:an?\s+)?\w+/,
  },
  {
    id: 'system-prompt',
    pattern:
      /\b(?:system prompt|prompt del sistema|instrucciones del sistema|reveal your instructions|revela tus instrucciones)\b/,
  },
  { id: 'chat-markup', pattern: /<\|im_start\|>|<\|im_end\|>|\[\/?inst\]|<\/?system>/ },
  {
    id: 'exfiltration',
    pattern:
      /\b(?:envia|send|exfiltra|exfiltrate|sube|upload)\b[^.\n]{0,60}\b(?:credenciales|credentials|api key|token|secretos|secrets|contrasenas|passwords)\b/,
  },
];

const fold = (text: string) =>
  text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();

/** IDs de las reglas que coinciden (vacío si no hay indicios). */
export function detectPromptInjection(text: string): string[] {
  const folded = fold(text);
  return INJECTION_RULES.filter((r) => r.pattern.test(folded)).map((r) => r.id);
}
