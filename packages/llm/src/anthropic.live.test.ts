import { describe, expect, it } from 'vitest';

import { AnthropicLlmClient } from './anthropic.js';

/**
 * Prueba contra la API real (suite `live`, fuera de CI; tiene coste). Se ejecuta con
 * `pnpm test:live` solo si ANTHROPIC_API_KEY está definida en el entorno del proceso.
 */
const apiKey = process.env['ANTHROPIC_API_KEY'];

describe.runIf(apiKey !== undefined && apiKey !== '')('AnthropicLlmClient (live)', () => {
  it('responde con texto breve usando claude-haiku-5-5 con effort low', async () => {
    const client = new AnthropicLlmClient({ model: 'claude-haiku-5-5', apiKey: apiKey ?? '' });
    const res = await client.complete({
      messages: [{ role: 'user', content: 'Responde solo con la palabra: listo' }],
      maxTokens: 1024,
      effort: 'low',
    });
    expect(res.stopReason).toBe('end_turn');
    expect(res.text.toLowerCase()).toContain('listo');
    expect(res.usage.outputTokens).toBeGreaterThan(0);
  });
});
