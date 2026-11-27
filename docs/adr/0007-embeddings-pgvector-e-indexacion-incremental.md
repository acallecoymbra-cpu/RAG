# ADR 0007 — Embeddings, almacén pgvector e indexación incremental

- **Estado:** aceptado
- **Fecha:** 2026-11-27
- **Etapa:** 5
- **Decisores:** responsable del proyecto (aprobó el plan y las decisiones 1 a 6 de la etapa 5) + agente

## Contexto

Hay que indexar de forma incremental, idempotente y segura ante fallos, con varios proveedores de embeddings, sin mezclar modelos y sin que dos indexaciones del mismo proyecto se pisen.

## Decisiones

### 1. Adaptadores de embeddings (`packages/embeddings`)

- **Cliente JSON común:**
  - timeout por intento (**60 s** por defecto);
  - reintentos con backoff exponencial de 0,5 s a 8 s y jitter de hasta el 25 %, solo para 408, 409, 429, 5xx y errores de red; respeta `retry-after` y `retry-after-ms`;
  - límite de peticiones por minuto (`embedder.requestsPerMinute`) y de concurrencia (`embedder.concurrency`, por defecto **2**);
  - errores como `ExternalServiceError` sin cuerpos.
- **`VoyageEmbedder`:**
  - `POST https://api.voyageai.com/v1/embeddings` con `input`, `model`, `input_type`, `output_dimension` y `output_dtype: float`, y `Authorization: Bearer`;
  - lotes de como mucho **1.000** textos y del máximo de tokens del modelo, con un margen del 80 % porque los tokens se estiman;
  - la respuesta (`data[].embedding`, `data[].index`, `usage.total_tokens`) se valida con zod, se reordena por `index` y se comprueba la dimensión.
- **OpenAI:**
  - `POST /v1/embeddings` con `encoding_format: float`;
  - `dimensions` solo en `text-embedding-3*`;
  - como mucho **2.048** entradas y **300.000** tokens por petición, y 8.192 tokens por entrada.
- **Local (decisión 4):** el protocolo `/v1/embeddings` compatible con OpenAI, que exponen TEI (verificado en su README) y Ollama (verificado en docs.ollama.com). Sin `dimensions`, lotes de **32** por defecto (el máximo por defecto de TEI) y clave opcional (`apiKeyEnv`). No distingue consulta de documento porque el protocolo no lo admite.
- **Claves:** `createEmbedder` las lee de `embedder.apiKeyEnv`; si faltan, `ConfigError` con el nombre de la variable. `embedderModelId` da el identificador sin necesitar claves; lo usa `doctor`.

### 2. Esquema y vector sin dimensión fija (decisión 1)

- **Migración `0002`:** `documents`, `chunks`, `index_runs` y `project_index_meta` en un único esquema compartido por todos los proyectos. Todas las filas llevan `project_id` y todas las consultas filtran por él.
- **Vector:** `chunks.embedding` es `vector` **sin dimensión**, con `dims` y la restricción `vector_dims(embedding) = dims`.
  - Por cada dimensión usada se crea un índice HNSW **parcial de expresión**: `USING hnsw ((embedding::vector(D)) vector_cosine_ops) WHERE dims = D`.
  - Es el patrón documentado por pgvector para varias dimensiones en una columna. Las consultas repiten el cast y el predicado, y un test comprueba con `EXPLAIN` que se usa el índice.
- **Búsqueda léxica:** columna `tsv` generada con `to_tsvector('simple', qakb_unaccent(contexto + texto))`. `qakb_unaccent` es un envoltorio `IMMUTABLE` de `unaccent` con el diccionario explícito, porque una columna generada exige funciones inmutables.
- **Búsqueda vectorial:**
  - usa `SET LOCAL hnsw.iterative_scan = strict_order`: con filtros, pgvector filtra después del índice, y el escaneo iterativo (≥ 0.8) sigue buscando hasta reunir `topK`;
  - la búsqueda léxica une los términos con OR (`plainto_tsquery` los une con AND) y ordena por `ts_rank_cd`. La etapa 6 la afinará.
- **Filtros por metadatos:** `jsonb @>`, que sirve tanto para igualdad de escalares como para «la lista contiene».

### 3. Sin mezclar modelos

- `project_index_meta` guarda el modelo (`voyage:voyage-4@1024`) y la dimensión.
- Si cambian, la indexación falla con `INDEX_MODEL_MISMATCH` y un mensaje que pide `--reindex`.
- `--reindex` borra el índice del proyecto y lo reconstruye con el modelo nuevo.
- `replaceDocument` exige un índice inicializado y la dimensión del proyecto.

### 4. Indexación incremental (`indexProject`, en `packages/ingest`, solo con puertos)

1. **Bloqueo:** `pg_try_advisory_lock(hashtextextended('qakb:index:<proyecto>'))`. Si está ocupado, `INDEX_LOCKED` sin esperar (decisión 2).
2. **Comprobación del modelo** (punto 3).
3. **Selección:** ingesta (etapa 3) y comparación de `contentHash` con los documentos activos del almacén; los que no cambiaron se omiten.
4. **Nuevos o modificados:** chunking, contextualización (solo los tipos configurados), embeddings por lotes de **16** documentos y **una transacción por documento** (`replaceDocument`: upsert del documento, borrado de sus chunks e inserción de los nuevos).
5. **Ausentes en la fuente:** se borran (`delete`) o se marcan como borrados (`tombstone`), según `store.deletedDocuments` (por defecto `delete`; decisión 3). **No se borra nada** con `--since` (decisión 5) ni si la ingesta tuvo errores: un documento ilegible o una carpeta que no existe no deben vaciar el índice.
6. **Registro:** cada ejecución queda en `index_runs` con inicio, fin, estado, contadores y errores (ubicación y motivo, nunca contenido).
7. **Reanudable:** lo confirmado se queda. Como el hash de un documento solo se guarda junto con sus chunks, la siguiente ejecución completa lo pendiente sin duplicar.

- **Fallos:** un `ExternalServiceError` reintentable (ya reintentado) marca como fallidos los documentos de su lote y la ejecución continúa. Cualquier otro error la detiene con estado `failed`.
- **`--since <fecha>`:** usa `updatedAt` o los metadatos `updated`/`updatedAt`. Un documento sin fecha se procesa (por precaución), y los que no se procesan cuentan como «sin cambios».

### 5. CLI

- `qakb ingest --project <id> [--reindex] [--since <fecha>] [--contextualize]` indexa; `--dry-run` no escribe.
- `qakb doctor --project <id>` comprueba:
  - conexión, extensiones (`vector`, `unaccent`) y tablas;
  - modelo y dimensión del índice frente a la configuración;
  - documentos y chunks por tipo;
  - si hay varios modelos;
  - estado y antigüedad de la última ejecución.
- El error de conexión de `doctor` no muestra el mensaje del driver, porque podría incluir la URL.

## Alternativas consideradas

| Alternativa                                            | Por qué no                                                                                                      |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Tabla por proyecto con `vector(D)`                     | DDL por proyecto y migraciones dinámicas; el índice parcial consigue lo mismo con un solo esquema               |
| `halfvec` para admitir 2048 dimensiones                | No hace falta con 1024 (el valor por defecto); se puede añadir otra columna e índice si un proyecto lo necesita |
| Esperar el bloqueo con un tiempo máximo                | Una indexación larga dejaría el segundo proceso colgado; fallar rápido es más claro (decisión 2)                |
| Tombstone por defecto                                  | Acumula filas sin valor para la búsqueda; queda como opción (decisión 3)                                        |
| APIs propias de TEI (`/embed`) y Ollama (`/api/embed`) | Dos clientes distintos; `/v1/embeddings` es común a los dos y a OpenAI (decisión 4)                             |
| Una sola transacción para toda la ingesta              | Un fallo al final desharía todo; por documento, el progreso se conserva                                         |

## Consecuencias

- **Positivas:**
  - re-ingerir sin cambios cuesta 0 embeddings;
  - un corte a mitad converge en la siguiente ejecución;
  - no se mezclan modelos;
  - nunca se vacía el índice por una fuente ilegible.
- **Negativas:**
  - `--reindex` deja el índice vacío mientras se reconstruye;
  - la búsqueda léxica es básica hasta la etapa 6;
  - el limitador de ritmo es por proceso (no global entre procesos).
- **Riesgos:**
  - los límites de peticiones por minuto de Voyage y OpenAI no se verificaron (sus páginas de referencia no los indican). Por eso `requestsPerMinute` no tiene valor por defecto y el SDK reintenta los 429;
  - `pg_try_advisory_lock` es de sesión: si el proceso muere, Postgres lo libera al cerrarse la conexión.

## Versiones verificadas (2026-11-27)

| Componente                       | Valor                                                                                                                                                                            | Fuente                                                    |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| pgvector                         | expresión + índice parcial para varias dimensiones; HNSW: `vector` ≤ 2000, `halfvec` ≤ 4000; `<=>` y `vector_cosine_ops`; `hnsw.ef_search` = 40; `hnsw.iterative_scan` (≥ 0.8.0) | github.com/pgvector/pgvector (README)                     |
| Voyage `/v1/embeddings`          | campos y límites del punto 1; 1.000 textos; tokens por petición: 320K (`voyage-4`), 1M (`-lite`), 120K (`-large`)                                                                | docs.voyageai.com/reference/embeddings-api                |
| OpenAI `/v1/embeddings`          | 2.048 entradas, 300.000 tokens por petición, 8.192 por entrada; `dimensions` en `text-embedding-3`; 1536 y 3072 por defecto                                                      | developers.openai.com (referencia y guía de embeddings)   |
| TEI                              | ruta `/v1/embeddings` compatible con OpenAI; `--max-client-batch-size` = 32                                                                                                      | github.com/huggingface/text-embeddings-inference (README) |
| Ollama                           | `/v1/embeddings` con `model`, `input` (texto o lista), `encoding format` y `dimensions`                                                                                          | docs.ollama.com/api/openai-compatibility                  |
| Límites de peticiones por minuto | **No verificados**                                                                                                                                                               | —                                                         |

## Cómo se verifica

- **`apps/cli/src/ingest.int.test.ts`** (Postgres real con testcontainers), con los criterios de la etapa:
  - la primera ingesta indexa todo, la segunda no hace nada, modificar actualiza solo ese documento y borrar lo elimina;
  - un fallo a mitad converge en la siguiente ejecución;
  - cambiar de modelo sin `--reindex` falla;
  - dos ingestas concurrentes: una falla con `INDEX_LOCKED`;
  - `doctor` en verde.
- **`packages/store/src/pgvector-store.int.test.ts`:**
  - transacción por documento, dimensiones e índice HNSW (con `EXPLAIN`);
  - búsqueda vectorial y léxica, filtros, tombstone, ejecuciones, bloqueo y reset.
- **`packages/ingest/src/index-project.test.ts`:** el pipeline con fakes, más las regresiones de la fuente inexistente y del lote reintentable.
- **`packages/embeddings/src/embeddings.test.ts`:** reintentos, ritmo, concurrencia, lotes, orden y dimensiones.
- **Test `live` de Voyage:** con clave, también compara la estimación de tokens con `usage.total_tokens`.
