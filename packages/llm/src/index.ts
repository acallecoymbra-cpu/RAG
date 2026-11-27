/** Nombre del paquete. */
export const packageName = '@qakb/llm' as const;

export {
  AnthropicLlmClient,
  createAnthropicLlmClient,
  type AnthropicLlmClientOptions,
} from './anthropic.js';
