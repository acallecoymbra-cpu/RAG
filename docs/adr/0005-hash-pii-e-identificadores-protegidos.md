# ADR 0005 — Hash de documentos, enmascarado de PII e identificadores protegidos

- **Estado:** aceptado
- **Fecha:** 2026-11-27
- **Etapa:** 3
- **Decisores:** responsable del proyecto (ajustes 1 a 3 de la etapa 3 y decisiones 1 a 3 del plan) + agente

## Contexto

La etapa 3 convierte fuentes heterogéneas en `SourceDocument` limpios y sin PII. Había que decidir:

1. sobre qué texto se calcula el `contentHash` y qué lo invalida;
2. cómo evitar que el enmascarado destruya los identificadores del dominio de QA (TC-45, #231), imprescindibles para recuperar después;
3. qué hacer cuando un dato personal y un identificador protegido se solapan;
4. hasta dónde llega la detección de nombres de persona con reglas.

## Decisiones

### 1. `contentHash` = `sha256(rulesVersion + "\0" + texto normalizado y enmascarado)`

- Se calcula **siempre** sobre el texto ya normalizado **y enmascarado** (título + cuerpo). Nunca se guarda un hash del texto original: el hash de un dato de baja entropía (un teléfono de 9 dígitos, un DNI) se revierte por fuerza bruta en segundos.
- `rulesVersion` = `<NORMALIZER_VERSION>|<PiiMasker.version>`. Por ejemplo, `norm-v1|pii-v1:3fa1c2d4`:
  - `NORMALIZER_VERSION` (`norm-v1`) sube cuando cambian las reglas de normalización;
  - `PiiMasker.version` = `pii-v1:<sha8>`, donde `sha8` es la huella de la configuración efectiva: detectores de la fuente, `pii.protectedPatterns` y `pii.personLabels`;
  - una fuente sin PII (solo fuera de `prod`) usa `pii-off`.
- Consecuencia: cambiar las reglas o la configuración de PII cambia el hash de todos los documentos afectados, y la ingesta incremental (etapa 5) los reindexa aunque el texto original no haya cambiado.
- `rulesVersion` se guarda en `metadata.rulesVersion` para trazabilidad.
- Se sustituye la definición de `CLAUDE.md` §5 (`contentHash = sha256(textoNormalizado)`).

### 2. Identificadores protegidos configurables

`project.yaml` → `pii.protectedPatterns`: expresiones regulares cuyas coincidencias nunca se enmascaran. La lista por defecto (`DEFAULT_PROTECTED_PATTERNS`) protege:

| Tipo                                     | Ejemplos                                           |
| ---------------------------------------- | -------------------------------------------------- |
| Claves de ticket, test case, story o bug | `TC-45`, `US-12`, `BUG-123`, `QA-1024`             |
| Referencias con almohadilla              | `#231`                                             |
| Montos con moneda                        | `5.000 €`, `1,250.00 USD`, `€ 30`, `$15`           |
| Fechas                                   | `2026-11-27`, `2026-11-27T10:00:00Z`, `27/11/2026` |
| Versiones con prefijo                    | `v2.3.1`, `versión 1.4`, `@1.2.3`                  |

- Las versiones exigen un prefijo (`v`, `versión`, `@`). Sin él, un teléfono escrito `600.111.222` coincidiría con un patrón de versión y quedaría sin enmascarar.
- Si un proyecto define `protectedPatterns`, **sustituye** la lista por defecto, no la amplía.
- Al cargar el proyecto se rechazan las expresiones que no compilan, las de más de 300 caracteres y las que tienen cuantificadores anidados (`(\w+)+`), la causa típica de ReDoS.

### 3. Solapamiento: el dato personal se respeta solo si queda entero dentro de un identificador protegido

- Si está **contenido por completo** en una coincidencia protegida, no se enmascara.
- Con solapamiento **parcial** se enmascara. Ejemplo: `ES91-2100-0418-4502-0005-1332` empieza como una clave de ticket (`ES91-2100`), pero el IBAN la desborda, así que se enmascara como `<ACCOUNT_n>`.
- Entre detectores se resuelve por prioridad, de mayor a menor: `iban`, `card`, `national_id`, `email`, `person_name`, `phone`. A igual prioridad gana el tramo más largo.

### 4. Detección por reglas con validadores

| Tipo        | Regla                                                                                                                                                                                               | Marcador          |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| email       | regex                                                                                                                                                                                               | `<EMAIL_n>`       |
| iban        | regex + mod 97; se prueba el prefijo válido más largo, para no perder `… 1332 EUR`                                                                                                                  | `<ACCOUNT_n>`     |
| card        | 13-19 dígitos + Luhn                                                                                                                                                                                | `<CARD_n>`        |
| national_id | DNI/NIE + letra de control                                                                                                                                                                          | `<NATIONAL_ID_n>` |
| phone       | E.164 con `+` (8-15 dígitos) o 9 dígitos españoles que empiezan por 6-9                                                                                                                             | `<PHONE_n>`       |
| person_name | solo tras una etiqueta (`pii.personLabels`: «Cliente: Ana Pérez») o con el valor de un campo declarado en `pii.personFields` (por ejemplo `reporter`), que además se enmascara en todo el documento | `<PERSON_n>`      |

- **Reemplazo consistente por documento:** el puerto recibe todos los textos de un documento (título, cuerpo y valores de texto de los metadatos) en una sola llamada. El mismo valor recibe el mismo número en todos ellos.
- **Falsos negativos aceptados y documentados:**
  - nombres en texto libre sin etiqueta;
  - IBAN o tarjetas con dígito de control erróneo (no se distinguen de un número cualquiera);
  - teléfonos pegados a otros números.
- **Falsos positivos posibles:** cualquier número de 9 cifras que empiece por 6-9 sin estar protegido, como un número de expediente.
- El puerto `PiiMasker` permite cambiar este adaptador por un servicio externo (por ejemplo, Presidio) sin tocar el pipeline.

### 5. Seguridad de los mensajes de error

Los motivos de error de la ingesta nunca repiten contenido del documento. Los errores de `yaml` y de `JSON.parse` citan fragmentos del texto, así que se sustituyen por la línea, la columna y el código del error.

### 6. Normalización (`norm-v1`)

Pasos, en orden:

1. quitar el BOM y los caracteres de ancho cero;
2. CRLF y CR → LF;
3. Unicode NFC;
4. tabuladores → 2 espacios y fuera los espacios al final de línea;
5. firmas: el bloque tras `-- ` y las despedidas automáticas («Enviado desde mi…»);
6. logs de más de **40** líneas (en bloques ``` o líneas seguidas con marca de tiempo o nivel) truncados a 10 + 10 líneas con la marca `[… N líneas de log omitidas …]`;
7. como mucho una línea en blanco seguida.

El mismo documento con CRLF o LF, con o sin BOM, produce el mismo texto y el mismo hash (test).

## Alternativas consideradas

| Alternativa                                                        | Por qué no                                                                                                                           |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| Hash del texto original                                            | Reversible por fuerza bruta en datos de baja entropía; además no cambia si cambian las reglas                                        |
| Versión de reglas guardada aparte, fuera del hash                  | Habría que comparar dos campos; con la versión dentro del hash, la ingesta incremental solo compara uno                              |
| Protección por solapamiento parcial                                | Un patrón demasiado amplio dejaría pasar datos personales reales                                                                     |
| Detectar nombres en texto libre con una lista de nombres o con NER | Muchos falsos positivos (apellidos que son palabras comunes) o una dependencia de un modelo; se deja para un adaptador tipo Presidio |
| `protectedPatterns` que amplía la lista por defecto                | No permitiría quitar un patrón por defecto que dé problemas en un proyecto                                                           |

## Consecuencias

- **Positivas:**
  - los identificadores de QA sobreviven, y la recuperación (etapa 6) podrá encontrar «Bug #231» por su ID;
  - el hash es seguro y sensible a las reglas;
  - el enmascarador es intercambiable.
- **Negativas:**
  - cambiar una regla reindexa todo lo afectado, lo que en la etapa 5 tiene coste de embeddings;
  - los nombres sin etiqueta no se detectan.
- **Riesgos:**
  - un patrón protegido mal escrito podría proteger PII. Se mitiga con la regla de contención completa, con la validación ReDoS y con tests de casos positivos y de falsos positivos;
  - el texto de los `.spec.ts` también se enmascara (por ejemplo, IBAN en datos de prueba). Es intencionado: el código indexado no debe llevar datos personales.

## Cómo se verifica

- `packages/ingest/src/pii/pii.test.ts`:
  - «Bug #231» y «TC-45» intactos junto a un correo y un IBAN enmascarados;
  - solapamiento parcial;
  - patrones propios;
  - falsos positivos conocidos;
  - versión y determinismo.
- `packages/ingest/src/normalize.test.ts`: snapshots y equivalencia CRLF/LF/BOM.
- `packages/ingest/src/ingest.test.ts`:
  - idempotencia, clasificación heredada e inyección marcada;
  - el hash depende de las reglas;
  - ningún dato personal del corpus sobrevive;
  - PII obligatoria en `prod`.
- `packages/core/src/config/project.test.ts`: validación de `protectedPatterns` (regex inválida y ReDoS) y fuente sin `classification`.
