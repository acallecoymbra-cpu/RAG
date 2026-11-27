import { charsForTokens, estimateTokens } from './tokens.js';

/** Una sección de Markdown: su ruta de encabezados y su texto (incluida la línea del encabezado). */
export interface Section {
  readonly headings: readonly string[];
  readonly text: string;
}

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

/**
 * Divide un Markdown en secciones por encabezados (`#` … `######`). Ignora los `#` dentro de bloques
 * de código. El texto anterior al primer encabezado es una sección sin encabezados.
 */
export function splitSections(markdown: string): Section[] {
  const sections: Section[] = [];
  const stack: { level: number; title: string }[] = [];
  let current: string[] = [];
  let currentHeadings: string[] = [];
  let inFence = false;

  const flush = () => {
    const text = current.join('\n').trim();
    if (text !== '') sections.push({ headings: currentHeadings, text });
  };

  for (const line of markdown.split('\n')) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const match = inFence ? null : HEADING.exec(line);
    if (match) {
      flush();
      const level = match[1]?.length ?? 1;
      while (stack.length > 0 && (stack.at(-1)?.level ?? 0) >= level) stack.pop();
      stack.push({ level, title: match[2] ?? '' });
      currentHeadings = stack.map((s) => s.title);
      current = [line];
    } else {
      current.push(line);
    }
  }
  flush();
  return sections;
}

/** Últimos `tokens` estimados de un texto, empezando en un límite de palabra. */
function tail(text: string, tokens: number): string {
  if (tokens <= 0) return '';
  const chars = [...text];
  const slice = chars.slice(Math.max(0, chars.length - charsForTokens(tokens))).join('');
  const firstSpace = slice.indexOf(' ');
  return (
    firstSpace > 0 && slice.length === charsForTokens(tokens) ? slice.slice(firstSpace + 1) : slice
  ).trim();
}

/** Corta un bloque demasiado grande por líneas y, si una línea no cabe, por caracteres. */
function hardSplit(block: string, budget: number): string[] {
  const out: string[] = [];
  let current = '';
  for (const line of block.split('\n')) {
    const candidate = current === '' ? line : `${current}\n${line}`;
    if (estimateTokens(candidate) <= budget) {
      current = candidate;
      continue;
    }
    if (current !== '') out.push(current);
    if (estimateTokens(line) <= budget) {
      current = line;
    } else {
      const chars = [...line];
      const size = charsForTokens(budget);
      for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''));
      current = '';
    }
  }
  if (current !== '') out.push(current);
  return out;
}

/** Un bloque con una etiqueta opcional (por ejemplo, la sección a la que pertenece). */
export interface LabeledBlock {
  readonly text: string;
  readonly label?: string;
}

/** Pieza empaquetada: su texto y la etiqueta de su primer bloque. */
export interface PackedPiece {
  readonly text: string;
  readonly label?: string;
}

/**
 * Empaqueta bloques en piezas de como mucho `budget` tokens, conservando la etiqueta del primer
 * bloque de cada pieza. Cada pieza, salvo la primera, empieza con un solape de `overlapTokens`
 * tomado del final de la anterior, marcado con «…».
 */
export function packLabeled(
  blocks: readonly LabeledBlock[],
  budget: number,
  overlapTokens: number,
): PackedPiece[] {
  const pieces: PackedPiece[] = [];
  let current = '';
  let label: string | undefined;
  const overlap = Math.min(overlapTokens, Math.floor(budget / 3));

  const start = (previous: string) => {
    const t = tail(previous, overlap);
    return t === '' ? '' : `…${t}`;
  };
  const push = () => {
    if (current !== '')
      pieces.push(label === undefined ? { text: current } : { text: current, label });
  };

  const expanded: LabeledBlock[] = blocks.flatMap((b): LabeledBlock[] =>
    estimateTokens(b.text) > budget
      ? hardSplit(b.text, budget - overlap - 1).map((text) =>
          b.label === undefined ? { text } : { text, label: b.label },
        )
      : [b],
  );
  for (const block of expanded) {
    const candidate = current === '' ? block.text : `${current}\n\n${block.text}`;
    if (estimateTokens(candidate) <= budget) {
      if (current === '') label = block.label;
      current = candidate;
      continue;
    }
    push();
    const prefix = current === '' ? '' : start(current);
    current = prefix === '' ? block.text : `${prefix}\n\n${block.text}`;
    if (estimateTokens(current) > budget) current = block.text;
    label = block.label;
  }
  push();
  return pieces;
}

/** Como `packLabeled`, para bloques sin etiqueta. */
export function packBlocks(
  blocks: readonly string[],
  budget: number,
  overlapTokens: number,
): string[] {
  return packLabeled(
    blocks.map((text) => ({ text })),
    budget,
    overlapTokens,
  ).map((p) => p.text);
}

/** Párrafos (separados por línea en blanco) de un texto. */
export function paragraphs(text: string): string[] {
  return text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
}
