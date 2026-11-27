import { describe, expect, it } from 'vitest';

import { packageName } from './index.js';

describe('@qakb/mcp-knowledge', () => {
  it('se puede importar (prueba de humo)', () => {
    expect(packageName).toBe('@qakb/mcp-knowledge');
  });
});
