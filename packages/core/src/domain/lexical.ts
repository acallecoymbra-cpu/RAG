/**
 * Preparación de la consulta léxica (corrección c de la etapa 6).
 *
 * `plainto_tsquery` une todos los términos con AND: una story completa («Como cliente quiero
 * transferir dinero entre mis cuentas») casi nunca coincide entera con un fragmento. Aquí el texto
 * se tokeniza igual que la columna `tsv` (`simple` + `unaccent`: minúsculas y sin tildes), se quitan
 * las stopwords en español e inglés (lista versionada abajo) y los términos se unen con OR; el orden
 * lo decide `ts_rank_cd`, que premia los fragmentos con más términos y más cercanos.
 */

/** Versión de la lista de stopwords y de la tokenización. Cambiarla cambia los candidatos léxicos. */
export const STOPWORDS_VERSION = 'stop-v1';

/** Máximo de términos de una consulta léxica (una story muy larga no debe generar una consulta enorme). */
export const MAX_LEXICAL_TERMS = 64;

// Palabras vacías del español (artículos, preposiciones, pronombres, auxiliares frecuentes), ya en
// minúsculas y sin tildes, como quedan tras la tokenización.
const ES = `a al algo algun alguna algunas alguno algunos ante antes aqui asi aun cada como con contra
cual cuales cuando de del desde donde dos e el ella ellas ello ellos en entre era eran es esa esas ese
eso esos esta estaba estan estar estas este esto estos fue fueron ha han hasta hay la las le les lo los
mas me mi mis mucho muy nada ni no nos nosotros o os otra otras otro otros para pero poco por porque
que quien quienes se sea ser si sin sino sobre son su sus tambien tan tanto te tiene tienen todo todos
tu tus u un una unas uno unos usted ustedes vosotros y ya yo`;

// Palabras vacías del inglés.
const EN = `a about above after again against all am an and any are as at be because been before being
below between both but by can could did do does doing down during each few for from further had has
have having he her here hers herself him himself his how i if in into is it its itself just me more
most my myself no nor not of off on once only or other our ours ourselves out over own same she should
so some such than that the their theirs them themselves then there these they this those through to
too under until up very was we were what when where which while who whom why will with would you your
yours yourself yourselves`;

// Muletillas de la plantilla de user story («Como X quiero Y para Z», «As a X I want Y so that Z»):
// aparecen en todas las stories y no distinguen ninguna.
const STORY_TEMPLATE = `quiero queremos poder pueda want wants like`;

export const STOPWORDS: ReadonlySet<string> = new Set(
  `${ES} ${EN} ${STORY_TEMPLATE}`.split(/\s+/).filter(Boolean),
);

/** Tokens en minúsculas y sin tildes (aproxima `simple` + `unaccent` de Postgres). */
export function lexicalTokens(text: string): string[] {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/**
 * Términos de la consulta léxica: tokens sin stopwords, sin duplicados (en orden de aparición) y
 * como mucho `MAX_LEXICAL_TERMS`. Se descartan las letras sueltas; los números se conservan
 * (importan en IDs y montos: «231», «5000»).
 */
export function lexicalTerms(text: string): string[] {
  const terms = new Set<string>();
  for (const token of lexicalTokens(text)) {
    if (STOPWORDS.has(token)) continue;
    if (token.length < 2 && !/^\p{N}$/u.test(token)) continue;
    terms.add(token);
    if (terms.size >= MAX_LEXICAL_TERMS) break;
  }
  return [...terms];
}
