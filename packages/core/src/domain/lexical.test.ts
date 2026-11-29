import { describe, expect, it } from 'vitest';

import { MAX_LEXICAL_TERMS, STOPWORDS, lexicalTerms } from './lexical.js';

describe('lexicalTerms', () => {
  it('una story completa queda en sus términos con significado', () => {
    expect(lexicalTerms('Como cliente quiero transferir dinero entre mis cuentas')).toEqual([
      'cliente',
      'transferir',
      'dinero',
      'cuentas',
    ]);
    expect(lexicalTerms('As a customer I want to transfer money so that I can pay')).toEqual([
      'customer',
      'transfer',
      'money',
      'pay',
    ]);
  });

  it('normaliza tildes y mayúsculas, quita duplicados y conserva números', () => {
    expect(lexicalTerms('LÍMITE límite diario 5000 € #231 a')).toEqual([
      'limite',
      'diario',
      '5000',
      '231',
    ]);
  });

  it('una consulta solo de stopwords no genera términos', () => {
    expect(lexicalTerms('de la que y el')).toEqual([]);
  });

  it('limita el número de términos', () => {
    const long = Array.from({ length: 100 }, (_, i) => `termino${i}`).join(' ');
    expect(lexicalTerms(long)).toHaveLength(MAX_LEXICAL_TERMS);
  });

  it('las stopwords ya están en minúsculas y sin tildes (como los tokens)', () => {
    for (const w of STOPWORDS)
      expect(w).toBe(
        w
          .normalize('NFD')
          .replace(/\p{Diacritic}/gu, '')
          .toLowerCase(),
      );
  });
});
