# ADR 0006 — Chunking estructural, contextualización con caché y adaptador de Anthropic

- **Estado:** aceptado
- **Fecha:** 2026-11-27
- **Etapa:** 4
- **Decisores:** responsable del proyecto (aprobó el plan de la etapa 4: caché persistente en archivos, adaptador de Anthropic ahora, seguir sin contexto al agotar el límite) + agente

## Contexto

Los documentos de la etapa 3 hay que trocearlos en fragmentos (chunks) que respeten la unidad natural de cada artefacto, y opcionalmente enriquecerlos con un prefijo de contexto generado por un LLM (_Contextual Retrieval_). Había que decidir:

- cómo contar tokens sin un tokenizador oficial en JavaScript;
- dónde persistir la caché del contexto;
- cómo controlar el coste;
- con qué SDK y qué parámetros se llama a Claude.

## Decisiones

### 1. Estrategias por tipo (`chunk-v1`)

| Tipo                            | Unidad                                                       | Si no cabe                                                                                       |
| ------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `user_story`                    | story completa                                               | un chunk por criterio de aceptación, con el título y la descripción resumida (¼ del presupuesto) |
| `test_case`, `bug`, `test_code` | el artefacto completo                                        | por secciones Markdown, cada pieza con el título                                                 |
| `business_rule`                 | la regla, con la cabecera `[Estado · Versión · Actualizada]` | por secciones                                                                                    |
| `api_spec`                      | un endpoint (`MÉTODO /ruta` + operación en YAML)             | el endpoint en partes con método y ruta repetidos; si no es OpenAPI, por secciones               |
| estrategia `fixed`              | secciones con solape (`overlapTokens`), marcado con «…»      | —                                                                                                |

- IDs: `chunkId(documentId, índice, sha256(texto))`.
- Metadatos: los del documento más `documentHash`, `strategy`, `chunkerVersion` y, según el caso, `section`, `criterion`, `endpoint` y `part`.
- La función es pura: mismo documento, mismos chunks.

### 2. Tokens: estimación conservadora

- Se usa `ceil(puntos de código / 3)` y los chunkers aprovechan solo el **90 %** del `maxTokens` configurado.
- Los tokenizadores BPE suelen dar entre 3,5 y 4,5 caracteres por token en español e inglés, así que la estimación sobrestima, que es el lado seguro.
- **No verificado** contra el tokenizador real de Voyage. En la etapa 5 un test `live` comparará la estimación con el conteo real.

### 3. Contexto separado del texto

- El prefijo va en `chunk.context` y `chunk.text` no cambia, para poder citar el texto real.
- `textForIndexing(chunk)` = `context + "\n\n" + text`: se usa para embeber y para la búsqueda léxica.
- El `contentHash` del chunk es el de su texto. El contexto tiene su propia caché.

### 4. `LlmContextualizer` (`ctx-v1`)

- **Prompt:**
  - instrucciones de sistema fijas;
  - el documento (como mucho **6000** tokens estimados) y el fragmento, delimitados con `<documento>` y `<fragmento>` y declarados como datos no confiables;
  - respuesta de una o dos frases, recortada a **80** tokens.
- **Caché por** `sha256(hash del documento, hash del chunk, modelo, versión del prompt)`, detrás del puerto `KeyValueCache`:
  - cambiar el documento, el fragmento, el modelo o el prompt invalida la entrada;
  - el hash del documento incluye la versión de las reglas de PII (ADR 0005), así que cambiar esas reglas también la invalida.
- **Caché persistente en archivos** (decisión 1): `FileKeyValueCache` en `<contextualization.cacheDir>/<proyecto>/context/<xx>/<clave>.txt`.
  - Solo admite claves hexadecimales, lo que impide rutas como `../x`.
  - La escritura es atómica (archivo temporal + renombrado).
  - `.qakb-cache/` está en `.gitignore`.
  - Si en el futuro hace falta compartirla entre máquinas, se añade un adaptador de Postgres al mismo puerto.
- **Control de coste:**
  - `contextualization.maxCallsPerRun` (por defecto **500**): al agotarse, el resto de chunks sigue sin contexto y se cuenta (decisión 3);
  - `contextualization.concurrency` (por defecto **4**) con un limitador propio, sin dependencias;
  - la llamada se reserva antes de esperar, así que el límite se respeta aunque haya concurrencia.
- **Fallos:**
  - una negativa (`refusal`), un texto vacío o un `ExternalServiceError` reintentable (ya reintentado por el SDK) dejan el chunk sin contexto y se cuentan en `failures`, sin guardarse en caché;
  - un error no reintentable (clave inválida, petición inválida) detiene la ejecución.
- Solo se aplica a los tipos con `chunking.<tipo>.contextualize: true`, que exige un `llm` (regla de `checkProjectRules`). Está desactivado por defecto.

### 5. Adaptador `AnthropicLlmClient` (decisión 2)

- **SDK:** `@anthropic-ai/sdk` **1.14.0**, fijado y en `packages/llm`; el núcleo sigue sin SDKs.
- **Comportamiento verificado** ejecutando el SDK instalado con un `fetch` falso:
  - envía `Authorization: Bearer <clave>` (no `x-api-key`) y `anthropic-version: 2026-10-21`;
  - los reintentos del SDK aplican backoff exponencial de 0,5 s a 8 s con jitter de hasta el 25 % y respetan `retry-after`; reintenta 408, 409, 429, 5xx y errores de red;
  - el adaptador usa por defecto `maxRetries: 3` y un timeout de **60 s** por intento.
- **Parámetros:**
  - no envía `temperature` (los modelos actuales y la API `2026-10-21` la rechazan, así que se quitó del puerto) ni configuración de `thinking` (se usa la del modelo);
  - `output_config.effort` solo si se pide;
  - el contextualizador pide `effort: 'low'` y `max_tokens: 1024`, porque el pensamiento adaptativo cuenta dentro de `max_tokens` y un valor bajo podría quedarse sin texto.
- **Modelos:** `llm.model` (por defecto `claude-opus-5-5`) y `llm.bulkModel` (por defecto `claude-haiku-5-5`, usado para contextualizar).
- **Validación:** la respuesta se valida con zod (forma mínima). `stop_reason` se mapea a `end_turn | max_tokens | stop_sequence | refusal | other`.
- **Errores:** salen como `ExternalServiceError` (`EXTERNAL_SERVICE_FAILED`) con `status` y `retryable`, sin el contenido de la petición.
- **Clave:** la lee `createAnthropicLlmClient` desde la variable indicada en `llm.apiKeyEnv`. Si falta, `ConfigError` con el nombre de la variable.
- **No incluido:** prompt caching del documento repetido entre los chunks de un mismo documento. Es una optimización de coste candidata cuando se use de verdad.

## Alternativas consideradas

| Alternativa                                        | Por qué no                                                                                         |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Tokenizador de un tercero (por ejemplo, de OpenAI) | No es el de Voyage ni el de Claude; añade una dependencia y una precisión falsa                    |
| `count_tokens` de Anthropic para cada chunk        | Una llamada de red por chunk para trocear; mide el tokenizador de Claude, no el del embedder       |
| Caché en Postgres ya                               | El almacén llega en la etapa 5; el puerto permite añadirlo después sin cambiar el contextualizador |
| Fallar al agotar `maxCallsPerRun`                  | Una ingesta grande quedaría bloqueada por un límite de coste; mejor avanzar y reportar             |
| Contexto dentro de `chunk.text`                    | Se perdería el texto original para citarlo                                                         |
| `fetch` directo a la API                           | El SDK oficial aporta tipos, errores tipados y reintentos probados                                 |

## Consecuencias

- **Positivas:**
  - chunks alineados con los artefactos de QA, citables tal cual;
  - contextualización barata en reejecuciones (0 llamadas si nada cambió);
  - coste acotado y visible;
  - el LLM real está listo para usarse.
- **Negativas:**
  - la estimación de tokens no es exacta;
  - la caché en archivos es local a la máquina;
  - el prompt de cada chunk repite el documento.
- **Riesgos:**
  - Si cambian las reglas de PII o el prompt, la siguiente ejecución vuelve a llamar al LLM para todo lo afectado. Es correcto, pero cuesta dinero; el límite por ejecución lo acota.
  - `claude-haiku-5-5` cuesta **$0,10 / $0,50** por millón de tokens de entrada y salida (precios de la tabla de la skill `claude-api`, en caché a 2026-11-03).

## Versiones verificadas

| Componente            | Versión                                                 | Fuente                                                                                            | Fecha      |
| --------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ---------- |
| `@anthropic-ai/sdk`   | 1.14.0                                                  | registro npm (publicada el 2026-11-24); cabeceras y reintentos comprobados en el código instalado | 2026-11-27 |
| API de Anthropic      | `anthropic-version: 2026-10-21` (la que envía el SDK)   | ejecución del SDK con un `fetch` falso                                                            | 2026-11-27 |
| Modelos               | `claude-opus-5-5`, `claude-haiku-5-5`                   | skill `claude-api` (tabla de modelos)                                                             | 2026-11-27 |
| Tokenizador de Voyage | **No verificado**: estimación de 3 caracteres por token | —                                                                                                 | —          |

## Cómo se verifica

- `packages/chunking/src/chunking.test.ts`:
  - cada estrategia con documentos del corpus (US-8, TC-45, BUG-231, RN-001, API-TRANSFERS, API-BENEFICIARIES, specs);
  - casos límite: documento vacío, enorme, story sin criterios y API que no es OpenAPI;
  - determinismo y ningún chunk por encima del límite.
- `packages/chunking/src/contextualizer.test.ts`:
  - contexto aparte y de 80 tokens como máximo;
  - la segunda ejecución hace **0** llamadas (en memoria y en disco);
  - límite de llamadas, concurrencia máxima, negativas, fallos reintentables y no reintentables;
  - la caché rechaza claves que no son hashes.
- `packages/llm/src/anthropic.test.ts`: petición, respuesta, reintentos 429/529, errores tipados sin contenido, respuesta con forma inesperada, error de red, cancelación y clave desde el entorno.
- `packages/llm/src/anthropic.live.test.ts`: llamada real con `claude-haiku-5-5` (suite `live`, fuera de CI, solo con `ANTHROPIC_API_KEY`).
- `apps/cli/src/run.test.ts`: `ingest --dry-run --contextualize` con `FakeLlm` y caché en disco (1 llamada y luego 0).
