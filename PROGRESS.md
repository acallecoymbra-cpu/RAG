# PROGRESS — QA Knowledge Agent

**Etapa actual:** 5 cerrada (embeddings, pgvector e indexación incremental). A la espera de la instrucción de la etapa 6.
**Última actualización:** 2026-11-27

## Hecho

### Etapa 0 — Arranque

- Versiones verificadas y stack aceptado en el ADR 0001: Node 24, TS 6.0, zod 4, MCP SDK v2.
- Sección 3 de `CLAUDE.md` corregida.

### Etapa 1 — Monorepo, calidad e infraestructura

- pnpm workspaces con **10** paquetes y **3** apps (`@qakb/*`), cada uno compilable y con su prueba de humo. TS 6.0.3 estricto con project references. `tsconfig.base.json` sin opciones deprecadas (ADR 0002).
- Entorno fijado:
  - `.nvmrc` = 24.22.3;
  - `engines`;
  - `packageManager: pnpm@12.23.0` (corepack);
  - `pnpm doctor:env`.
  - El humano eligió Windows nativo con nvm-windows, sin Volta.
- Calidad:
  - ESLint 10 + typescript-eslint 8.74 (strict) + Prettier 3.10 con `endOfLine: lf`;
  - `.gitattributes` y `.editorconfig`;
  - lint-staged + simple-git-hooks en pre-commit.
- Regla propia `qakb/import-boundaries` con **15** tests (ADR 0003).
- vitest 5.1.2 con 3 suites (`unit`, `integration`, `live`) y umbrales de cobertura por paquete. Los tests resuelven `@qakb/*` a `src` mediante alias.
- `@qakb/core`: `AppError` y `ConfigError` con códigos estables, `loadEnv` con zod (mensajes legibles y sin valores), y `createLogger` con pino, `correlationId` y redacción de secretos hasta **4** niveles.
- Infraestructura:
  - `infra/docker-compose.yml` con `pgvector/pgvector:0.8.7-pg18-trixie` y healthcheck;
  - migraciones SQL con node-pg-migrate 9.0.0; la migración `0001` crea `vector` y `unaccent`;
  - `db:up`, `db:down` y `db:migrate` multiplataforma.
- CLI `qakb doctor`, que valida el entorno.
- CI en `.github/workflows/ci.yml`:
  - job `verify`;
  - job `integration` con servicio pgvector, migraciones up/down/up y testcontainers.
  - `ci/README.md` anuncia Azure Pipelines y Jenkins para la etapa 10.
  - Repo público `acallecoymbra-cpu/RAG`. Primera ejecución en verde (run `46053209870`, 2026-11-27): `verify` con **51** tests e `integración` con migraciones up/down/up y **4** tests.
- `tools/infra-consistency.test.ts` comprueba que la imagen sea la misma en compose y CI, que todas las dependencias tengan versión exacta y que `.nvmrc`, `engines` y `packageManager` sean coherentes.
- Documentación: `README.md` (requisitos de Docker para testcontainers en Windows), `ci/README.md` y ADR 0002 y 0003.

### Etapa 2 — Dominio, puertos y project.yaml

- Dominio en `@qakb/core` con zod 4 como fuente de verdad: `SourceDocument`, `Chunk`, `RetrievedChunk`, `Query` y `EmbeddedChunk`. Los IDs `documentId`, `chunkId` y `contentHash` son deterministas (`CLAUDE.md` §5).
- **12** puertos con TSDoc en `packages/core/src/ports/`. Sus fakes deterministas se publican en `@qakb/core/testing`; `FakeEmbedder` genera vectores por hash, normalizados.
- Errores con código estable: `CONFIG_INVALID`, `PROJECT_NOT_FOUND`, `INVALID_ARGUMENT`, `DIMENSION_MISMATCH`.
- `parseOrThrow` valida con el locale `es` de zod 4 por llamada e indica rutas exactas (`sources[2].pii.enabled`). Los mensajes de entorno ya salen en español.
- `ProjectConfigSchema` y `checkProjectRules`:
  - perfiles `dev | ci | prod`; en `prod` la PII es obligatoria y no se permiten fakes;
  - política de datos con `classification` y `dataPolicy.externalProviders.allowedSources`; una fuente `real` nunca va a un proveedor externo, en ningún perfil;
  - embedder Voyage `voyage-4`/**1024** por defecto, validado contra el catálogo verificado; máximo **2000** dimensiones (límite HNSW de pgvector).
- `loadProjectConfig`:
  - impide rutas como `../x`;
  - indica línea y columna en los errores de YAML;
  - interpola `${VAR}`;
  - devuelve la configuración congelada.
- `pnpm schema:generate` escribe `projects/_schema/project.schema.json` con `z.toJSONSchema` (`io: input`). Un test falla si el archivo está desactualizado. `_template` y `demo-bank` lo enlazan con `yaml-language-server`.
- CLI: `qakb doctor --project <id>`.
- Tests:
  - `env-example.test.ts` compara los nombres de `.env.example` con `BaseEnvSchema`. `env-example.guard.test.ts` analiza su código y garantiza que solo lee `.env.example`;
  - `architecture.test.ts` impide que `core` dependa de SDKs.
- Documentación: `docs/architecture.md` (diagramas Mermaid), ADR 0004, README y guías de estudio de las etapas 1 y 2 (`docs/etapas/`).

### Etapa 3 — Ingesta, normalización y PII

- Ajustes previos: regla de evidencia en `CLAUDE.md` §6.4; `env-example.guard.test.ts`; riesgos resueltos fuera de `PROGRESS.md` y del informe de la etapa 1.
- `core`:
  - `SourceDocument.classification`, heredada de la fuente; una fuente sin ella se rechaza;
  - `documentHash(rulesVersion, texto normalizado y enmascarado)`;
  - puerto `PiiMasker` con `version` y reemplazo consistente por documento;
  - `IngestError` (`INGEST_DOCUMENT_INVALID`);
  - `pii.protectedPatterns` (validado contra regex inválidas y ReDoS), `personFields` y `personLabels`;
  - conector `typescript-tests`.
- `@qakb/ingest`:
  - `normalizeText` (`norm-v1`);
  - `RuleBasedPiiMasker` (`pii-v1`: email, IBAN mod 97, tarjeta Luhn, DNI/NIE, teléfono, nombres con etiqueta o de campos declarados), con identificadores de QA protegidos;
  - `FileSystemConnector` (Markdown + front-matter, JSON, YAML, mapeo de campos);
  - `TestCodeConnector` (AST de TypeScript, un documento por test);
  - `detectPromptInjection` (marca `metadata.flags`);
  - `ingestProject` (errores por documento sin detener la ingesta, PII obligatoria en `prod`, idempotente).
- Corpus sintético de `demo-bank`: **20** stories, **42** test cases, **15** bugs, **11** reglas (RN-001 en dos versiones), **2** specs de API y **3** archivos `.spec.ts` (**7** tests). Incluye **3** documentos con intentos de inyección y PII junto a IDs protegidos en la misma línea (BUG-231). LF en git (`git ls-files --eol`: 93 `i/lf w/lf`).
- CLI: `qakb ingest --project <id> --dry-run [--projects-dir <ruta>]`.
- Documentación: ADR 0005, `CLAUDE.md` §5 y §7, README, `docs/architecture.md` y guía de estudio de la etapa 3.

### Etapa 4 — Chunking estructural y contextualización

- `@qakb/chunking`:
  - `StructuralChunker` (`chunk-v1`): story completa o un chunk por criterio; test case, bug y test completos o por secciones con título; regla con estado, versión y vigencia; un chunk por endpoint de OpenAPI; estrategia `fixed` por secciones con solape;
  - tokens estimados (1 cada 3 caracteres) con margen del 10 %;
  - `LlmContextualizer` (`ctx-v1`): prefijo de 80 tokens como máximo en `chunk.context`, caché por (documento, chunk, modelo, prompt), `maxCallsPerRun` y concurrencia limitada;
  - `FileKeyValueCache` (persistente, claves hash, escritura atómica).
- `@qakb/llm`: `AnthropicLlmClient` con `@anthropic-ai/sdk` **1.14.0** (timeout, reintentos con backoff y jitter del SDK, `effort`, respuesta validada, `ExternalServiceError` sin contenido) y test `live` opcional.
- `core`:
  - puerto `KeyValueCache`;
  - `LlmRequest.effort` (sin `temperature`) y `stopReason: refusal`;
  - `ExternalServiceError`;
  - `project.yaml` con `contextualization` y reglas (`contextualize` exige `llm`; `overlapTokens < maxTokens`).
- CLI: `qakb ingest --dry-run` muestra los chunks por tipo; `--contextualize` usa el LLM y la caché.
- Corpus de `demo-bank`: **102** chunks, ninguno por encima del límite.
- Documentación: ADR 0006, README, `CLAUDE.md` §7, `docs/architecture.md`, informe y guía de estudio de la etapa 4.

### Etapa 5 — Embeddings, pgvector e indexación incremental

- `@qakb/embeddings`:
  - Voyage, OpenAI y local (`/v1/embeddings` de TEI u Ollama);
  - lotes, timeout, reintentos con backoff y jitter, `retry-after`, ritmo y concurrencia;
  - respuestas validadas y dimensión comprobada;
  - `createEmbedder` y `embedderModelId`;
  - test `live` de Voyage (compara la estimación de tokens con el conteo real).
- Migración `0002`: `documents`, `chunks` (vector sin dimensión fija, `tsv` generada con `qakb_unaccent`), `index_runs` y `project_index_meta`.
- `PgVectorStore`:
  - transacción por documento;
  - índice HNSW parcial de expresión por dimensión (comprobado con `EXPLAIN`);
  - búsqueda vectorial (escaneo iterativo) y léxica;
  - filtros jsonb, tombstone, ejecuciones y `pg_try_advisory_lock`.
- `indexProject`:
  - incremental por hash, sin mezclar modelos (`INDEX_MODEL_MISMATCH`, `--reindex`) y reanudable;
  - borra o marca los ausentes, nunca con `--since` ni con errores de ingesta;
  - bloqueo `INDEX_LOCKED`.
- CLI: `qakb ingest` escribe (`--reindex`, `--since`, `--dry-run`); `qakb doctor --project` comprueba base de datos, índice, conteos y última ejecución.
- Defecto corregido: una carpeta de fuente inexistente devolvía 0 documentos sin error (podía vaciar el índice); ahora es un error y no se borra nada. `connector.path` admite rutas absolutas.
- Ejecución real contra Postgres local con la CLI compilada:
  - primera ingesta: **97** añadidos;
  - segunda: **97** sin cambios;
  - `doctor` en verde con **102** chunks.
- Documentación: ADR 0007, README, `CLAUDE.md` §7, `docs/architecture.md`, informe y guía de estudio de la etapa 5.

## Pendiente

- Etapa 6: recuperación híbrida, RRF, reranking y citas.
- **`.env.example` y las claves de proveedores (`ANTHROPIC_API_KEY`, `VOYAGE_API_KEY`, `OPENAI_API_KEY`):** el LLM de Anthropic lee su clave de `llm.apiKeyEnv` (por defecto `ANTHROPIC_API_KEY`). Esa variable no está en `BaseEnvSchema` ni en `.env.example`. Decisión pendiente del humano: documentarla en `.env.example` (el agente no puede editarlo) y añadirla al esquema como opcional.
- **`pnpm verify` completo:** el clasificador de permisos bloquea su ejecución por el agente desde la etapa 3, aunque el humano lo autorizó. Hasta que se añada una regla de permisos, el agente ejecuta los pasos por separado sin `env-example.test.ts` (con la lista de archivos como evidencia) y el humano ejecuta `pnpm verify` al cerrar.

## Deuda técnica

- `typescript` fijado en **6.0.3**: typescript-eslint 8.74 solo soporta TS < 6.1. Se sube cuando typescript-eslint soporte TS ≥ 6.1 o 7.
- `minimumReleaseAgeExclude: eslint-config-prettier@10.1.9` en `pnpm-workspace.yaml`. La versión se publicó el **2026-11-27 08:39 UTC** (`npm view eslint-config-prettier time`). El repo no fija `minimumReleaseAge`, así que aplica el valor por defecto de pnpm 12, que **no está verificado**. Revisar el **2026-12-04**: quitar la excepción y comprobar que `pnpm install --frozen-lockfile` sigue funcionando.
- El workflow de CI no tiene lint de sintaxis propio (actionlint). Se valorará en la etapa 10 junto con las demás plantillas.
- Embeddings de OpenAI y modelo de rerank de Voyage sin verificar (ADR 0004): se verificarán al implementar sus adaptadores.
- Más de 2000 dimensiones (`halfvec`) pendiente de decidir en la etapa 5.
- PII: los nombres en texto libre sin etiqueta no se detectan (ADR 0005); candidato a un adaptador tipo Presidio.
- `TestCodeConnector` solo reconoce títulos literales; un `test(variable, …)` o una plantilla con interpolación se ignora.
- Tokens estimados sin verificar contra el tokenizador de Voyage (ADR 0006). Hay un test `live` que lo comprueba, pero solo se ejecuta con `VOYAGE_API_KEY`.
- Límites de peticiones por minuto de Voyage y OpenAI sin verificar (ADR 0007); `requestsPerMinute` no tiene valor por defecto.
- Búsqueda léxica básica (OR de términos + `ts_rank_cd`); se afinará en la etapa 6.
- El prompt de contextualización repite el documento en cada chunk; prompt caching pendiente si se usa a escala.

## Riesgos abiertos

- `nvm use` cambia la versión de Node **global** en la máquina: otros proyectos ahora usan la 24.
- El primer `test:integration` necesita Docker Desktop en marcha y acceso a Docker Hub.
- La CLI carga el `.env` del directorio actual. Por `CLAUDE.md` §6.4, el agente la ejecuta desde una carpeta sin `.env` y usa `--projects-dir`.

## Plan de etapas

| #   | Etapa                                        | Depende de                     | Riesgo principal                                                         |
| --- | -------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------ |
| 1   | Monorepo, calidad, infraestructura ✅        | 0                              | —                                                                        |
| 2   | Dominio, puertos, project.yaml ✅            | 1                              | Un mal diseño de los puertos afecta a todas las etapas siguientes        |
| 3   | Ingesta, normalización, PII ✅               | 2                              | Falsos positivos o negativos de PII; AST de tests                        |
| 4   | Chunking y contextualización ✅              | 3                              | Coste del LLM; determinismo del caché                                    |
| 5   | Embeddings, pgvector, ingesta incremental ✅ | 2, 4                           | Convergencia tras un fallo; bloqueo por advisory lock; mezcla de modelos |
| 6   | Recuperación híbrida y citas                 | 5                              | Calidad léxica con contenido mixto español/inglés; presupuesto por tipo  |
| 7   | Servidor MCP `team-knowledge`                | 6                              | Cambios del SDK v2 y de la especificación 2026-07-28                     |
| 8   | App demo, Playwright y Test Agents           | 7                              | Herramienta joven; el healer no debe relajar aserciones                  |
| 9   | Evaluación continua                          | 6 (8 para los tests generados) | Tamaño del golden set; coste del embedder real                           |
| 10  | Trackers, CI, OTel                           | 5, 9                           | APIs y permisos externos; escritura solo como borrador                   |
| 11  | Multiproyecto y release 1.0                  | todas                          | Fugas entre proyectos; benchmark de 10K documentos                       |
