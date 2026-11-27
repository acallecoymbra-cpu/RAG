import { describe, expect, it } from 'vitest';

import { packageName } from './index.js';

describe('@qakb/integrations', () => {
  it('se puede importar (prueba de humo)', () => {
    expect(packageName).toBe('@qakb/integrations');
  });
});
