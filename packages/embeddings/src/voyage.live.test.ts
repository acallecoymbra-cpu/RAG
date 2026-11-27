import { estimateTokens } from '@qakb/core';
import { describe, expect, it } from 'vitest';

import { createVoyageEmbedder } from './embedders.js';

/**
 * Prueba contra la API real de Voyage (suite `live`, fuera de CI; tiene coste mínimo).
 * Solo se ejecuta si VOYAGE_API_KEY está definida. Comprueba además que la estimación de tokens
 * (ADR 0006) no se queda por debajo del conteo real de Voyage.
 */
const apiKey = process.env['VOYAGE_API_KEY'];

describe.runIf(apiKey !== undefined && apiKey !== '')('VoyageEmbedder (live)', () => {
  it('devuelve vectores normalizados de 1024 dimensiones y la estimación de tokens es conservadora', async () => {
    const embedder = createVoyageEmbedder({
      apiKey: apiKey ?? '',
      model: 'voyage-4',
      dimensions: 1024,
    });
    const texts = [
      'Como cliente quiero transferir dinero a la cuenta de otra persona indicando su IBAN.',
      'Bug #231: un doble clic en «Transferir» duplica la transferencia de 150,00 €.',
      'The online banking session expires after 5 minutes of inactivity.',
    ];
    const vectors = await embedder.embed(texts, 'document');
    expect(vectors).toHaveLength(3);
    for (const v of vectors) {
      expect(v).toHaveLength(1024);
      expect(Math.hypot(...v)).toBeCloseTo(1, 2);
    }
    const estimated = texts.reduce((n, t) => n + estimateTokens(t), 0);
    expect(embedder.usage.totalTokens).toBeGreaterThan(0);
    expect(estimated).toBeGreaterThanOrEqual(embedder.usage.totalTokens);
  });
});
