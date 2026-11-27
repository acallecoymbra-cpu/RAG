import type { SourceDocument } from '@qakb/core';
import { stringify as toYaml, parse as parseYaml } from 'yaml';

import { packBlocks, packLabeled, paragraphs, splitSections } from './split.js';
import { clampToTokens, estimateTokens } from './tokens.js';

/** Una pieza de texto que se convertirá en chunk, con metadatos propios. */
export interface Piece {
  readonly text: string;
  readonly meta: Readonly<Record<string, string | number>>;
}

export interface StrategyContext {
  /** Presupuesto efectivo de tokens por chunk (ya con margen de seguridad). */
  readonly budget: number;
  readonly overlapTokens: number;
}

const titleLine = (doc: SourceDocument) => `# ${doc.title}`;

/** ¿El texto ya empieza con un encabezado que contiene el título? */
const startsWithTitle = (doc: SourceDocument, text: string) =>
  /^#{1,6}\s/.test(text) && text.split('\n', 1)[0]?.includes(doc.title) === true;

/**
 * Fallback por secciones Markdown con solape: cada pieza lleva el título del documento y la ruta
 * de encabezados de su primera sección.
 */
export function sectionsWithOverlap(
  doc: SourceDocument,
  ctx: StrategyContext,
  header?: string,
): Piece[] {
  const prefix = [titleLine(doc), header].filter(Boolean).join('\n');
  const room = Math.max(16, ctx.budget - estimateTokens(prefix) - 2);
  const sections = splitSections(doc.text).filter(
    (s) => !(s.headings.length === 1 && s.text === titleLine(doc)),
  );
  const blocks = sections.flatMap((s) => {
    const label = s.headings.at(-1);
    const texts = estimateTokens(s.text) > room ? paragraphs(s.text) : [s.text];
    return texts.map((text) => (label === undefined ? { text } : { text, label }));
  });
  return packLabeled(blocks, room, ctx.overlapTokens).map((piece, i) => {
    const body = piece.text;
    const text = startsWithTitle(doc, body)
      ? header
        ? `${header}\n\n${body}`
        : body
      : `${prefix}\n\n${body}`;
    const section = piece.label ?? doc.title;
    return { text, meta: { part: i + 1, section } };
  });
}

/** El documento completo si cabe; si no, por secciones (sin solape: son unidades naturales). */
export function wholeOrSections(
  doc: SourceDocument,
  ctx: StrategyContext,
  header?: string,
): Piece[] {
  const body = startsWithTitle(doc, doc.text) ? doc.text : `${titleLine(doc)}\n\n${doc.text}`;
  const whole = header ? `${header}\n\n${body}` : body;
  if (estimateTokens(whole) <= ctx.budget) return [{ text: whole, meta: {} }];
  return sectionsWithOverlap(doc, { ...ctx, overlapTokens: 0 }, header);
}

const CRITERIA_HEADING = /^#{1,6}\s+(?:criterios de aceptaci[oó]n|acceptance criteria)\s*$/im;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/;

/**
 * User story: la story completa. Si no cabe, un chunk por criterio de aceptación, repitiendo el
 * título y la descripción resumida. Sin criterios reconocibles, por secciones.
 */
export function userStory(doc: SourceDocument, ctx: StrategyContext): Piece[] {
  const whole = wholeOrSections(doc, ctx);
  if (whole.length === 1) return whole;

  const match = CRITERIA_HEADING.exec(doc.text);
  if (!match) return whole;
  const before = doc.text.slice(0, match.index).trim();
  const after = doc.text.slice(match.index + match[0].length);
  const nextHeading = after.search(/^#{1,6}\s/m);
  const criteriaBlock = nextHeading >= 0 ? after.slice(0, nextHeading) : after;
  const criteria = criteriaBlock
    .split('\n')
    .map((l) => LIST_ITEM.exec(l)?.[1]?.trim())
    .filter((c): c is string => c !== undefined && c !== '');
  if (criteria.length === 0) return whole;

  const description = before
    .split('\n')
    .filter((l) => !startsWithTitle(doc, l))
    .join('\n')
    .trim();
  const summary = clampToTokens(description, Math.floor(ctx.budget / 4));
  return criteria.map((criterion, i) => {
    const text = [
      titleLine(doc),
      summary,
      `Criterio de aceptación ${i + 1}/${criteria.length}: ${criterion}`,
    ]
      .filter(Boolean)
      .join('\n\n');
    return { text: clampToTokens(text, ctx.budget), meta: { criterion: i + 1 } };
  });
}

/** Regla de negocio: la regla completa con una cabecera de estado, versión y vigencia. */
export function businessRule(doc: SourceDocument, ctx: StrategyContext): Piece[] {
  const parts: string[] = [];
  const m = doc.metadata;
  if (typeof m['status'] === 'string') parts.push(`Estado: ${m['status']}`);
  if (m['version'] !== undefined) parts.push(`Versión: ${String(m['version'])}`);
  if (typeof m['updated'] === 'string') parts.push(`Actualizada: ${m['updated']}`);
  const header = parts.length > 0 ? `[${parts.join(' · ')}]` : undefined;
  return wholeOrSections(doc, ctx, header);
}

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

/** Spec de API (OpenAPI en YAML o JSON): un chunk por endpoint. Si no es OpenAPI, por secciones. */
export function apiSpec(doc: SourceDocument, ctx: StrategyContext): Piece[] {
  let spec: unknown;
  try {
    spec = parseYaml(doc.text);
  } catch {
    return wholeOrSections(doc, ctx);
  }
  const paths =
    spec !== null && typeof spec === 'object' && 'paths' in spec
      ? (spec as { paths: unknown }).paths
      : undefined;
  if (paths === null || typeof paths !== 'object') return wholeOrSections(doc, ctx);

  const pieces: Piece[] = [];
  for (const [path, item] of Object.entries(paths as Record<string, unknown>)) {
    if (item === null || typeof item !== 'object') continue;
    for (const method of HTTP_METHODS) {
      const operation = (item as Record<string, unknown>)[method];
      if (operation === undefined) continue;
      const endpoint = `${method.toUpperCase()} ${path}`;
      const body = toYaml(operation, { lineWidth: 0 }).trim();
      const text = `API: ${doc.title}\n${endpoint}\n\n${body}`;
      const fits = estimateTokens(text) <= ctx.budget;
      if (fits) {
        pieces.push({ text, meta: { endpoint } });
      } else {
        packBlocks(
          body.split('\n'),
          ctx.budget - estimateTokens(`API: ${doc.title}\n${endpoint}`) - 2,
          0,
        ).forEach((part, i) =>
          pieces.push({
            text: `API: ${doc.title}\n${endpoint}\n\n${part}`,
            meta: { endpoint, part: i + 1 },
          }),
        );
      }
    }
  }
  return pieces.length > 0 ? pieces : wholeOrSections(doc, ctx);
}
