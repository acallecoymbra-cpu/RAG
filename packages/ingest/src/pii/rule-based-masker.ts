import type { PiiKind, PiiMasker, PiiMaskInput, PiiMaskResult } from '@qakb/core';
import { sha256Hex } from '@qakb/core';

import { isPlausiblePhone, isValidIban, isValidLuhn, isValidSpanishId } from './validators.js';

/** Versión de las reglas de detección. Súbela si cambian los detectores o los validadores. */
export const PII_RULES_VERSION = 'pii-v1';

/** Marcador por tipo: `<EMAIL_1>`, `<ACCOUNT_2>`… */
export const PII_TOKEN: Readonly<Record<PiiKind, string>> = {
  email: 'EMAIL',
  phone: 'PHONE',
  iban: 'ACCOUNT',
  card: 'CARD',
  national_id: 'NATIONAL_ID',
  person_name: 'PERSON',
};

/** Prioridad ante solapamientos entre detectores (menor gana). */
const PRIORITY: Readonly<Record<PiiKind, number>> = {
  iban: 0,
  card: 1,
  national_id: 2,
  email: 3,
  person_name: 4,
  phone: 5,
};

export interface RuleBasedPiiMaskerOptions {
  readonly detectors: readonly PiiKind[];
  /** Expresiones regulares de identificadores que nunca se enmascaran (project.yaml `pii.protectedPatterns`). */
  readonly protectedPatterns: readonly string[];
  /** Etiquetas tras las que aparece un nombre: «Cliente: Ana Pérez». */
  readonly personLabels: readonly string[];
}

interface Span {
  readonly start: number;
  readonly end: number;
  readonly kind: PiiKind;
  /** Valor canónico para el reemplazo consistente (nunca sale de esta clase). */
  readonly key: string;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Posiciones de los caracteres alfanuméricos de un tramo (para recortar candidatos). */
function alnumPositions(text: string, start: number, end: number): number[] {
  const out: number[] = [];
  for (let i = start; i < end; i++) if (/[A-Za-z0-9]/.test(text[i] ?? '')) out.push(i);
  return out;
}

/**
 * Busca el prefijo alfanumérico más largo (entre `min` y `max` caracteres) que pase `valid`.
 * Evita que un IBAN o una tarjeta seguidos de otra palabra (`… 1332 EUR`) dejen de detectarse.
 */
function longestValidPrefix(
  text: string,
  start: number,
  end: number,
  min: number,
  max: number,
  valid: (compact: string) => boolean,
): { end: number; compact: string } | undefined {
  const positions = alnumPositions(text, start, end);
  for (let len = Math.min(max, positions.length); len >= min; len--) {
    const compact = positions
      .slice(0, len)
      .map((i) => text[i])
      .join('');
    const last = positions[len - 1];
    if (last !== undefined && valid(compact)) return { end: last + 1, compact };
  }
  return undefined;
}

/**
 * Enmascarador basado en reglas (regex + validadores con dígito de control).
 *
 * - **email**, **iban** (mod 97), **card** (Luhn), **national_id** (DNI/NIE con letra de control),
 *   **phone** (E.164 con prefijo o 9 dígitos españoles) y **person_name** (solo tras una etiqueta
 *   configurada o si el nombre se conoce por un campo del front-matter).
 * - Un dato personal se respeta solo si queda ENTERO dentro de un identificador protegido; con
 *   solapamiento parcial se enmascara (ADR 0005).
 * - Reemplazo consistente dentro de una llamada: el mismo valor recibe el mismo marcador en todos
 *   los textos del documento.
 */
export class RuleBasedPiiMasker implements PiiMasker {
  readonly version: string;
  private readonly detectors: ReadonlySet<PiiKind>;
  private readonly protectedPatterns: readonly RegExp[];
  private readonly labelRegex: RegExp | undefined;

  constructor(options: RuleBasedPiiMaskerOptions) {
    this.detectors = new Set(options.detectors);
    this.protectedPatterns = options.protectedPatterns.map((p) => new RegExp(p, 'gu'));
    const labels = options.personLabels.map(escapeRegex).join('|');
    this.labelRegex =
      labels === ''
        ? undefined
        : new RegExp(
            `(?<!\\p{L})(?:${labels})\\s*:\\s*(\\p{Lu}[\\p{Ll}'-]+(?:\\s+(?:(?:de|del|la|los|y)\\s+)?\\p{Lu}[\\p{Ll}'-]+){1,3})`,
            'gdu',
          );
    const fingerprint = JSON.stringify({
      detectors: [...this.detectors].sort(),
      protectedPatterns: options.protectedPatterns,
      personLabels: options.personLabels,
    });
    this.version = `${PII_RULES_VERSION}:${sha256Hex(fingerprint).slice(0, 8)}`;
  }

  mask(input: PiiMaskInput): Promise<PiiMaskResult> {
    const findings: Partial<Record<PiiKind, number>> = {};
    const numbering = new Map<PiiKind, Map<string, number>>();
    const tokenFor = (span: Span): string => {
      let perKind = numbering.get(span.kind);
      if (!perKind) {
        perKind = new Map();
        numbering.set(span.kind, perKind);
      }
      let n = perKind.get(span.key);
      if (n === undefined) {
        n = perKind.size + 1;
        perKind.set(span.key, n);
      }
      findings[span.kind] = (findings[span.kind] ?? 0) + 1;
      return `<${PII_TOKEN[span.kind]}_${n}>`;
    };

    const names = (input.personNames ?? []).map((n) => n.trim()).filter((n) => n.length >= 2);
    const texts = input.texts.map((text) => {
      const spans = this.findSpans(text, names);
      let out = '';
      let cursor = 0;
      for (const span of spans) {
        out += text.slice(cursor, span.start) + tokenFor(span);
        cursor = span.end;
      }
      return out + text.slice(cursor);
    });
    return Promise.resolve({ texts, findings });
  }

  /** Tramos a enmascarar, sin solapamientos y en orden de aparición. */
  private findSpans(text: string, personNames: readonly string[]): Span[] {
    const candidates = this.candidates(text, personNames);
    const protectedSpans = this.protectedPatterns.flatMap((re) =>
      [...text.matchAll(re)].map((m) => ({ start: m.index, end: m.index + m[0].length })),
    );
    const isProtected = (c: Span) =>
      protectedSpans.some((p) => p.start <= c.start && c.end <= p.end);

    candidates.sort(
      (a, b) =>
        PRIORITY[a.kind] - PRIORITY[b.kind] ||
        b.end - b.start - (a.end - a.start) ||
        a.start - b.start,
    );
    const accepted: Span[] = [];
    for (const c of candidates) {
      if (isProtected(c)) continue;
      if (accepted.some((a) => c.start < a.end && a.start < c.end)) continue;
      accepted.push(c);
    }
    return accepted.sort((a, b) => a.start - b.start);
  }

  private candidates(text: string, personNames: readonly string[]): Span[] {
    const out: Span[] = [];
    const on = (kind: PiiKind) => this.detectors.has(kind);

    if (on('email')) {
      for (const m of text.matchAll(
        /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
      )) {
        out.push({
          start: m.index,
          end: m.index + m[0].length,
          kind: 'email',
          key: m[0].toLowerCase(),
        });
      }
    }
    if (on('iban')) {
      for (const m of text.matchAll(/\b[A-Z]{2}\d{2}(?:[ -]?[A-Z0-9]){11,40}/g)) {
        const hit = longestValidPrefix(text, m.index, m.index + m[0].length, 15, 34, isValidIban);
        if (hit) out.push({ start: m.index, end: hit.end, kind: 'iban', key: hit.compact });
      }
    }
    if (on('card')) {
      for (const m of text.matchAll(/(?<![\w-])\d(?:[ -]?\d){12,22}/g)) {
        const hit = longestValidPrefix(text, m.index, m.index + m[0].length, 13, 19, isValidLuhn);
        if (hit) out.push({ start: m.index, end: hit.end, kind: 'card', key: hit.compact });
      }
    }
    if (on('national_id')) {
      for (const m of text.matchAll(/(?<![\w-])(?:[XYZxyz]-?\d{7}|\d{8})-?[A-Za-z](?![\w])/g)) {
        const compact = m[0].replace(/-/g, '').toUpperCase();
        if (isValidSpanishId(compact)) {
          out.push({
            start: m.index,
            end: m.index + m[0].length,
            kind: 'national_id',
            key: compact,
          });
        }
      }
    }
    if (on('phone')) {
      for (const m of text.matchAll(/(?<![\w.+-])\+?\d[\d .-]{6,18}\d(?![\w])/g)) {
        if (isPlausiblePhone(m[0])) {
          out.push({
            start: m.index,
            end: m.index + m[0].length,
            kind: 'phone',
            key: m[0].replace(/\D/g, ''),
          });
        }
      }
    }
    if (on('person_name')) {
      if (this.labelRegex) {
        for (const m of text.matchAll(this.labelRegex)) {
          const group = m.indices?.[1];
          if (group) {
            out.push({
              start: group[0],
              end: group[1],
              kind: 'person_name',
              key: (m[1] ?? '').toLowerCase(),
            });
          }
        }
      }
      for (const name of personNames) {
        const re = new RegExp(`(?<!\\p{L})${escapeRegex(name)}(?!\\p{L})`, 'giu');
        for (const m of text.matchAll(re)) {
          out.push({
            start: m.index,
            end: m.index + m[0].length,
            kind: 'person_name',
            key: name.toLowerCase(),
          });
        }
      }
    }
    return out;
  }
}
