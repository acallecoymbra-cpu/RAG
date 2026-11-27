import { describe, expect, it } from 'vitest';

import { packageName } from './index.js';

describe('@qakb/retrieval', () => {
  it('se puede importar (prueba de humo)', () => {
    expect(packageName).toBe('@qakb/retrieval');
  });
});
