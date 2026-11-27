import { documentHash } from '@qakb/core';
import { describe, expect, it } from 'vitest';

import { NORMALIZER_VERSION, normalizeText } from './normalize.js';

const BOM = String.fromCharCode(0xfeff);
const ZWSP = String.fromCharCode(0x200b);
/** Acento agudo combinable (U+0301): «e» + ACUTE es la forma descompuesta de «é». */
const ACUTE = String.fromCharCode(0x301);

describe('normalizeText: snapshots', () => {
  it('documento de QA con ruido típico', () => {
    const input = [
      '# Bug #231: la transferencia se duplica\t',
      '',
      '',
      '',
      'Pasos:   ',
      '1. Pulsar «Transferir» dos veces',
      '',
      'Enviado desde mi iPhone',
      '-- ',
      'Ana — QA Lead',
      'Tel. interno 1234',
    ].join('\r\n');
    expect(normalizeText(input)).toMatchSnapshot();
  });

  it('log enorme dentro de un bloque de código', () => {
    const log = Array.from(
      { length: 60 },
      (_, i) => `2026-11-27T10:00:${String(i % 60).padStart(2, '0')} INFO paso ${i}`,
    );
    const input = ['Salida del job:', '```', ...log, '```', 'Fin.'].join('\n');
    expect(normalizeText(input)).toMatchSnapshot();
  });

  it('log enorme sin bloque de código (stack trace)', () => {
    const trace = [
      'ERROR TypeError: x is undefined',
      ...Array.from({ length: 50 }, (_, i) => `    at fn${i} (app.js:${i}:1)`),
    ];
    expect(normalizeText(['Traza:', ...trace, 'Siguiente párrafo.'].join('\n'))).toMatchSnapshot();
  });
});

describe('normalizeText: reglas', () => {
  it('aplica NFC: «é» compuesta y «e» + acento combinado son iguales', () => {
    expect(normalizeText(`cafe${ACUTE}`)).toBe(normalizeText('café'));
    expect(normalizeText(`cafe${ACUTE}`)).toBe('café');
  });

  it('quita BOM, caracteres de ancho cero y espacios sobrantes', () => {
    expect(normalizeText(`${BOM}  hola${ZWSP} mundo  \n\n\n\nadiós  `)).toBe('hola mundo\n\nadiós');
  });

  it('respeta los logs cortos y permite configurar el límite', () => {
    const lines = Array.from({ length: 5 }, (_, i) => `INFO línea ${i}`).join('\n');
    expect(normalizeText(lines)).toBe(lines);
    expect(normalizeText(lines, { maxLogLines: 3, keepLogLines: 1 })).toBe(
      'INFO línea 0\n[… 3 líneas de log omitidas …]\nINFO línea 4',
    );
  });

  it('un bloque de código sin cerrar también se trunca', () => {
    const input = ['```', ...Array.from({ length: 45 }, (_, i) => `l${i}`)].join('\n');
    expect(normalizeText(input)).toContain('[… 25 líneas de log omitidas …]');
  });

  it('es idempotente: normalizar dos veces da lo mismo', () => {
    const input = `${BOM}Título\r\n\r\n\r\nTexto\tcon tab  \r\n-- \r\nfirma`;
    expect(normalizeText(normalizeText(input))).toBe(normalizeText(input));
  });
});

describe('independencia del sistema operativo (ajuste 3)', () => {
  const lf =
    '# TC-45 Transferencia exitosa\n\nDado un cliente con saldo\nCuando transfiere 100 €\nEntonces ve la confirmación\n';
  const variants = {
    LF: lf,
    CRLF: lf.replace(/\n/g, '\r\n'),
    'CR (Mac clásico)': lf.replace(/\n/g, '\r'),
    'LF con BOM': BOM + lf,
    'CRLF con BOM': BOM + lf.replace(/\n/g, '\r\n'),
  };

  it.each(Object.entries(variants))(
    '%s produce el mismo texto y el mismo contentHash',
    (_, text) => {
      expect(normalizeText(text)).toBe(normalizeText(lf));
      const rules = `${NORMALIZER_VERSION}|pii-test`;
      expect(documentHash(rules, normalizeText(text))).toBe(documentHash(rules, normalizeText(lf)));
    },
  );
});
