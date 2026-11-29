import {
  DEFAULT_ID_PATTERNS,
  DEFAULT_PROTECTED_PATTERNS,
  PiiKindSchema,
  type PiiKind,
} from '@qakb/core';
import { describe, expect, it } from 'vitest';

import { RuleBasedPiiMasker } from './rule-based-masker.js';
import { isPlausiblePhone, isValidIban, isValidLuhn, isValidSpanishId } from './validators.js';

/** Datos falsos con dígito de control válido (ejemplos públicos de documentación). */
const IBAN = 'ES91 2100 0418 4502 0005 1332';
const CARD = '4111 1111 1111 1111';
const DNI = '12345678Z';
const NIE = 'X1234567L';

const masker = (overrides: Partial<{ detectors: PiiKind[]; protectedPatterns: string[] }> = {}) =>
  new RuleBasedPiiMasker({
    detectors: overrides.detectors ?? PiiKindSchema.options,
    protectedPatterns: overrides.protectedPatterns ?? [
      ...DEFAULT_ID_PATTERNS.map((p) => p.pattern),
      ...DEFAULT_PROTECTED_PATTERNS,
    ],
    personLabels: ['Cliente', 'Titular', 'Customer'],
  });

const maskOne = async (text: string, personNames: string[] = []) => {
  const result = await masker().mask({ texts: [text], personNames });
  return { text: result.texts[0], findings: result.findings };
};

describe('validadores', () => {
  it('IBAN: mod 97', () => {
    expect(isValidIban(IBAN.replace(/ /g, ''))).toBe(true);
    expect(isValidIban('GB82WEST12345698765432')).toBe(true);
    expect(isValidIban('ES9121000418450200051333')).toBe(false);
    expect(isValidIban('ES91')).toBe(false);
  });

  it('tarjeta: Luhn', () => {
    expect(isValidLuhn('4111111111111111')).toBe(true);
    expect(isValidLuhn('4111111111111112')).toBe(false);
    expect(isValidLuhn('1234')).toBe(false);
  });

  it('DNI y NIE con letra de control', () => {
    expect(isValidSpanishId(DNI)).toBe(true);
    expect(isValidSpanishId('12345678A')).toBe(false);
    expect(isValidSpanishId(NIE)).toBe(true);
    expect(isValidSpanishId('X1234567A')).toBe(false);
    expect(isValidSpanishId('1234567Z')).toBe(false);
    expect(isValidSpanishId('X12345678L')).toBe(false);
  });

  it('teléfono: E.164 con prefijo o 9 dígitos españoles', () => {
    expect(isPlausiblePhone('+34 612 345 678')).toBe(true);
    expect(isPlausiblePhone('612345678')).toBe(true);
    expect(isPlausiblePhone('512345678')).toBe(false);
    expect(isPlausiblePhone('20261127')).toBe(false);
  });
});

describe('identificadores protegidos (ajuste 1)', () => {
  it('«Bug #231» y «TC-45» sobreviven junto a un correo y una cuenta que sí se enmascaran', async () => {
    const line = `Bug #231 reproducido en TC-45 por ana.garcia@example.com con la cuenta ${IBAN}.`;
    const { text, findings } = await maskOne(line);
    expect(text).toBe('Bug #231 reproducido en TC-45 por <EMAIL_1> con la cuenta <ACCOUNT_1>.');
    expect(findings).toEqual({ email: 1, iban: 1 });
  });

  it.each([
    ['claves de ticket', 'Ver BUG-123, US-12, QA-1024 y TC-145.'],
    ['referencias con #', 'Relacionado con #231 y #4567.'],
    ['montos', 'Límite de 5.000 € o 1,250.00 USD; comisión € 30 y $15.'],
    ['fechas', 'Desde 2026-11-27T10:00:00Z hasta 27/11/2026.'],
    ['versiones', 'Corregido en v2.3.1 (versión 1.4, version 2.0.0, @1.2.3).'],
  ])('no enmascara %s', async (_, line) => {
    const { text, findings } = await maskOne(line);
    expect(text).toBe(line);
    expect(findings).toEqual({});
  });

  it('un dato personal con solapamiento parcial con un ID protegido se enmascara', async () => {
    // "ES91-2100" parece una clave de ticket, pero el IBAN completo la desborda.
    const { text } = await maskOne('Cuenta ES91-2100-0418-4502-0005-1332 bloqueada.');
    expect(text).toBe('Cuenta <ACCOUNT_1> bloqueada.');
  });

  it('un patrón protegido configurado puede proteger un formato propio', async () => {
    const custom = masker({ protectedPatterns: [String.raw`\bREF\s\d{9}\b`] });
    const { texts } = await custom.mask({ texts: ['REF 612345678 y móvil 612345679'] });
    expect(texts[0]).toBe('REF 612345678 y móvil <PHONE_1>');
  });
});

describe('detección y reemplazo', () => {
  it('detecta todos los tipos con marcadores numerados', async () => {
    const { text, findings } = await maskOne(
      `Cliente: Ana García López, DNI ${DNI}, NIE ${NIE}, tarjeta ${CARD}, tel. +34 612 345 678 y 699112233.`,
    );
    expect(text).toBe(
      'Cliente: <PERSON_1>, DNI <NATIONAL_ID_1>, NIE <NATIONAL_ID_2>, tarjeta <CARD_1>, tel. <PHONE_1> y <PHONE_2>.',
    );
    expect(findings).toEqual({ person_name: 1, national_id: 2, card: 1, phone: 2 });
  });

  it('el mismo valor recibe el mismo marcador en todos los textos del documento', async () => {
    const result = await masker().mask({
      texts: [
        'Reportado por ANA@example.com',
        'Contactar con ana@example.com o con luis@example.com',
        'ana@example.com',
      ],
    });
    expect(result.texts).toEqual([
      'Reportado por <EMAIL_1>',
      'Contactar con <EMAIL_1> o con <EMAIL_2>',
      '<EMAIL_1>',
    ]);
    expect(result.findings).toEqual({ email: 4 });
  });

  it('los nombres conocidos (campos del front-matter) se enmascaran en todo el documento', async () => {
    const result = await masker().mask({
      texts: ['Lucía Fernández', 'Asignado a lucía fernández; revisado por Luciano.'],
      personNames: ['Lucía Fernández'],
    });
    expect(result.texts).toEqual(['<PERSON_1>', 'Asignado a <PERSON_1>; revisado por Luciano.']);
  });

  it('los nombres en texto libre sin etiqueta NO se detectan (limitación documentada)', async () => {
    const { text } = await maskOne('Ana García abrió el ticket.');
    expect(text).toBe('Ana García abrió el ticket.');
  });

  it('un IBAN seguido de otra palabra en mayúsculas se detecta igual', async () => {
    const { text } = await maskOne(`Abonar en ${IBAN.replace(/ /g, '')} EUR`);
    expect(text).toBe('Abonar en <ACCOUNT_1> EUR');
  });
});

describe('falsos positivos conocidos', () => {
  it.each([
    ['IBAN con checksum inválido', 'Cuenta ES9121000418450200051333 de prueba'],
    ['número de pedido que no pasa Luhn', 'Pedido 4111 1111 1111 1112 enviado'],
    ['DNI con letra incorrecta', 'Documento 12345678A'],
    ['número de 9 cifras que no es móvil', 'Expediente 512345678'],
    ['códigos de error HTTP y puertos', 'HTTP 503 en localhost:4173'],
    ['un correo dentro de una frase sin arroba', 'escribir a soporte en example.com'],
  ])('%s no se enmascara', async (_, line) => {
    const { text } = await maskOne(line);
    expect(text).toBe(line);
  });
});

describe('versión y determinismo', () => {
  it('la versión depende de la configuración efectiva', () => {
    expect(masker().version).toMatch(/^pii-v1:[0-9a-f]{8}$/);
    expect(masker().version).toBe(masker().version);
    expect(masker({ detectors: ['email'] }).version).not.toBe(masker().version);
    expect(masker({ protectedPatterns: [] }).version).not.toBe(masker().version);
  });

  it('solo aplica los detectores activos', async () => {
    const result = await masker({ detectors: ['email'] }).mask({
      texts: ['ana@example.com y +34 612 345 678'],
    });
    expect(result.texts[0]).toBe('<EMAIL_1> y +34 612 345 678');
  });

  it('el resultado nunca contiene los valores originales', async () => {
    const result = await masker().mask({ texts: [`ana@example.com ${IBAN} ${DNI}`] });
    const serialized = JSON.stringify(result);
    for (const secret of ['ana@example.com', '2100', DNI]) expect(serialized).not.toContain(secret);
  });
});
