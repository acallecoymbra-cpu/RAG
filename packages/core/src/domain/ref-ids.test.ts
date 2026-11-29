import { describe, expect, it } from 'vitest';

import { DEFAULT_ID_PATTERNS } from '../config/project.js';
import { chunkRefIds, createIdExtractor } from './ref-ids.js';

const demoBank = createIdExtractor([
  ...DEFAULT_ID_PATTERNS.filter((p) => !p.pattern.startsWith('#')),
  { pattern: String.raw`#(\d+)\b`, canonical: 'BUG-$1' },
]);

describe('createIdExtractor', () => {
  it('con los patrones por defecto extrae claves y referencias #N tal cual, sin duplicados y ordenadas', () => {
    const ids = createIdExtractor(DEFAULT_ID_PATTERNS).extract(
      'Ver TC-45 y US-8; relacionado con #231. Otra vez TC-45.',
    );
    expect(ids).toEqual(['#231', 'TC-45', 'US-8']);
  });

  it('la forma canónica unifica «#231» y «BUG-231»', () => {
    expect(demoBank.extract('Bug #231 (ver BUG-231)')).toEqual(['BUG-231']);
  });

  it('no confunde montos, fechas ni versiones con IDs', () => {
    expect(demoBank.extract('150,00 € el 2026-11-20 en v2.3.0')).toEqual([]);
  });

  it('un patrón inválido es un error claro', () => {
    expect(() => createIdExtractor([{ pattern: '([a-z' }])).toThrow(/expresión regular inválida/);
  });

  it('ignora coincidencias vacías', () => {
    expect(createIdExtractor([{ pattern: 'x*' }]).extract('abc')).toEqual([]);
  });
});

describe('chunkRefIds', () => {
  it('une el externalId (literal y canonizado) y los IDs de los textos', () => {
    expect(chunkRefIds(demoBank, 'RN-001-V1', ['ver Bug #231', 'US-8'])).toEqual([
      'BUG-231',
      'RN-001',
      'RN-001-V1',
      'US-8',
    ]);
  });

  it('un externalId que no es un ID (ruta de archivo) se guarda tal cual', () => {
    expect(chunkRefIds(demoBank, 'transfers.spec.ts', [])).toEqual(['transfers.spec.ts']);
  });
});
