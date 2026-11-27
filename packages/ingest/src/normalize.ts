/**
 * Normalización de texto (ADR 0005). Su versión forma parte del hash de cada documento: si cambian
 * estas reglas, sube NORMALIZER_VERSION y la ingesta reindexa todo lo afectado.
 */
export const NORMALIZER_VERSION = 'norm-v1';

export interface NormalizeOptions {
  /** Un bloque de log con más líneas que esto se trunca. Por defecto, 40. */
  readonly maxLogLines?: number;
  /** Líneas que se conservan al principio y al final de un log truncado. Por defecto, 10. */
  readonly keepLogLines?: number;
}

const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;
/** Despedidas automáticas de clientes de correo (líneas completas). */
const SIGNATURE_LINE = /^(?:enviado desde mi \S+.*|sent from my \S+.*|get outlook for \S+.*)$/i;
/** Una línea de log: marca de tiempo o nivel al principio. */
const LOG_LINE =
  /^(?:\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|\[?\d{2}:\d{2}:\d{2}|\[?(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\b|\s+at\s+\S+)/;

const truncationMarker = (omitted: number) => `[… ${omitted} líneas de log omitidas …]`;

/** Recorta un bloque de líneas si supera el máximo, dejando una marca explícita. */
function truncateBlock(lines: string[], max: number, keep: number): string[] {
  if (lines.length <= max) return lines;
  return [
    ...lines.slice(0, keep),
    truncationMarker(lines.length - 2 * keep),
    ...lines.slice(-keep),
  ];
}

/**
 * Normaliza un texto para indexarlo. Función pura y determinista:
 *
 * 1. quita el BOM y los caracteres de ancho cero;
 * 2. CRLF y CR → LF (el mismo documento da el mismo texto en Windows, Linux y macOS);
 * 3. Unicode NFC (una «é» compuesta y una «e» + acento combinado son iguales);
 * 4. tabuladores → 2 espacios; espacios al final de línea fuera;
 * 5. firmas: el bloque tras un delimitador `-- ` y las despedidas automáticas («Enviado desde mi…»);
 * 6. logs enormes (bloques ``` o líneas seguidas con marca de tiempo/nivel) truncados con una marca;
 * 7. más de una línea en blanco seguida → una; sin espacios al principio ni al final.
 */
export function normalizeText(input: string, options: NormalizeOptions = {}): string {
  const max = options.maxLogLines ?? 40;
  const keep = options.keepLogLines ?? 10;

  const text = input
    .replace(ZERO_WIDTH, '')
    .replace(/\r\n?/g, '\n')
    .normalize('NFC')
    .replace(/\t/g, '  ');

  const raw = text.split('\n');
  // Delimitador de firma estándar (RFC 3676): una línea exactamente "-- ". Se corta desde ahí.
  const sigIndex = raw.findIndex((l) => l === '-- ');
  const lines = (sigIndex >= 0 ? raw.slice(0, sigIndex) : raw).map((l) => l.trimEnd());

  const out: string[] = [];
  let fence: string[] | undefined;
  let logRun: string[] = [];
  const flushLogRun = () => {
    out.push(...truncateBlock(logRun, max, keep));
    logRun = [];
  };

  for (const line of lines) {
    if (fence) {
      if (/^\s*```/.test(line)) {
        out.push(...truncateBlock(fence, max, keep), line);
        fence = undefined;
      } else {
        fence.push(line);
      }
      continue;
    }
    if (/^\s*```/.test(line)) {
      flushLogRun();
      out.push(line);
      fence = [];
      continue;
    }
    if (LOG_LINE.test(line)) {
      logRun.push(line);
      continue;
    }
    flushLogRun();
    if (SIGNATURE_LINE.test(line.trim())) continue;
    out.push(line);
  }
  if (fence) out.push(...truncateBlock(fence, max, keep));
  flushLogRun();

  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
