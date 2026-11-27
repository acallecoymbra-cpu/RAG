// @ts-check
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { RuleTester } from 'eslint';
import { afterAll, describe, it } from 'vitest';

import plugin from './import-boundaries.js';

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;
RuleTester.afterAll = afterAll;

const fixtures = join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures');
const retrievalFile = join(fixtures, 'packages', 'retrieval', 'src', 'index.ts');
const outsideFile = join(fixtures, 'otro.ts');

const rule = plugin.rules['import-boundaries'];
if (!rule) throw new Error('regla no encontrada');

const tester = new RuleTester({ languageOptions: { ecmaVersion: 2024, sourceType: 'module' } });

tester.run('qakb/import-boundaries', rule, {
  valid: [
    { filename: retrievalFile, code: "import { x } from '@qakb/core';" },
    { filename: retrievalFile, code: "import { fake } from '@qakb/core/testing';" },
    { filename: retrievalFile, code: "import { y } from './rrf.js';" },
    { filename: retrievalFile, code: "import { z } from '../src/budget.js';" },
    { filename: retrievalFile, code: "import { z } from 'zod';" },
    { filename: retrievalFile, code: "export * from './rrf.js';" },
    { filename: retrievalFile, code: "const m = await import('@qakb/core');" },
    // Fuera de packages/ y apps/ la regla no aplica.
    { filename: outsideFile, code: "import { s } from '@qakb/store';" },
  ],
  invalid: [
    {
      filename: retrievalFile,
      code: "import { PgVectorStore } from '@qakb/store';",
      errors: [{ messageId: 'undeclared' }],
    },
    {
      filename: retrievalFile,
      code: "export { PgVectorStore } from '@qakb/store';",
      errors: [{ messageId: 'undeclared' }],
    },
    {
      filename: retrievalFile,
      code: "const m = await import('@qakb/store');",
      errors: [{ messageId: 'undeclared' }],
    },
    {
      filename: retrievalFile,
      code: "import { internal } from '@qakb/core/src/internal.js';",
      errors: [{ messageId: 'deepImport' }],
    },
    {
      filename: retrievalFile,
      code: "import { PgVectorStore } from '../../store/src/pg.js';",
      errors: [{ messageId: 'escapesPackage' }],
    },
    {
      filename: retrievalFile,
      code: "export * from '../../store/src/pg.js';",
      errors: [{ messageId: 'escapesPackage' }],
    },
    {
      filename: retrievalFile,
      code: "import { rrf } from '@qakb/retrieval';",
      errors: [{ messageId: 'selfImport' }],
    },
  ],
});
