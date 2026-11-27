import { describe, expect, it } from 'vitest';

import { packageName } from './index.js';

describe('@qakb/embeddings', () => {
  it('se puede importar (prueba de humo)', () => {
    expect(packageName).toBe('@qakb/embeddings');
  });
});
