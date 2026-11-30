# PROGRESS — QA Knowledge Agent

**Etapa actual:** 7 cerrada (servidor MCP `team-knowledge` de solo lectura por stdio). Falta la prueba manual en Claude Code, que hace el humano (runbook §4). A la espera del plan de la etapa 8.
**Última actualización:** 2026-11-30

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

### Etapa 6 — Recuperación híbrida, RRF, reranking y citas

- **Ajustes previos (punto 0):**
  - freno contra borrados masivos (`store.maxDeleteRatio`, `--allow-mass-delete`, `MASS_DELETE_BLOCKED`);
  - cobertura combinada unit + integración en CI con umbral por paquete (`pnpm test:coverage`, ADR 0008): `store` **93,7 %**;
  - test de `Retry-After` ante un 429;
  - hook pre-push versionado con `pnpm test`, comprobado en un clon limpio;
  - claves de proveedores opcionales en el entorno y exigidas solo si el proyecto las usa;
  - test que impide valores en las variables secretas de `.env.example`; existe porque GitHub bloqueó un push con claves reales que nunca llegaron al remoto.
- **`ids.patterns` con forma canónica:** única definición de ID (PII, indexación y búsqueda). demo-bank declara `#(\d+)` → `BUG-$1`.
- **Migración 0003:**
  - `chunks.ref_ids` (`text[]` con GIN) y búsqueda exacta `searchIds`, que pone primero el propio documento;
  - `documents.pipeline_version`: cambiar el código de chunking/IDs o la configuración que afecta a un tipo reprocesa sus documentos.
- **Búsqueda léxica:** stopwords es/en versionadas (`stop-v1`), términos en OR como lexemas citados y `ts_rank_cd`. La story «Como cliente quiero transferir dinero entre mis cuentas» devuelve resultados.
- **Vía vectorial:** `ef_search` ≥ candidatos por consulta (40..1000) y escaneo iterativo. Test con un proyecto del **5 %** de los chunks: devuelve los **50** pedidos; el control sin la corrección devuelve menos.
- **`@qakb/retrieval`:**
  - filtros obligatorios (proyecto; `deprecated` fuera) y opcionales (tipos, tags, módulo);
  - tres vías en paralelo y fusión RRF (k = 60) con desempate por `chunkId`;
  - prioridad por ID, rerank opcional, deduplicación por documento, presupuesto por tipo con relleno y límite de tokens;
  - expansión con LLM y caché (desactivada por defecto);
  - degradación con `degraded` y aviso en el log; `RETRIEVAL_FAILED` solo si fallan todas las vías;
  - `formatContext`: DATOS NO CONFIABLES con nonce aleatorio por respuesta, delimitadores neutralizados dentro del contenido, citas y resumen de tipos.
- **Rerankers:** Voyage (`rerank-2.5`) y TEI local (`/rerank`, lotes de **32**) en `@qakb/embeddings`; desactivado por defecto.
- **CLI:** `qakb search --project <id> "…" [--explain] [--type] [--tag] [--module] [--include-deprecated] [--top-k]`.
- **Mini golden set:** `projects/demo-bank/golden/mini.yaml`, **7** consultas en integración con FakeEmbedder (vías léxica y por ID).
- **Embedder real local:** test en vivo con Ollama `bge-m3`, runbook `docs/runbooks/embedder-local.md` y workflow `live-retrieval.yml` (manual, semanal y en PR de retrieval/embeddings/store).
- **Presupuesto por tipo `{ min, max }`** (cuota reservada + tope; un número suelto es `max`), con el orden de ranking conservado. demo-bank reserva plazas para reglas, bugs y casos (ADR 0009).
- **Embedder real (Ollama `bge-m3`):** la story de transferencia sin IDs recupera RN-001 (2.º), BUG-231 (3.º) y TC-45 (10.º, por la cuota de `test_case`). Test en vivo en verde **sin cambiar su aserción**.
- **Documentación:** ADR 0008 y 0009, informe de cierre y guía de estudio.

### Etapa 7 — Servidor MCP `team-knowledge`

- **Consulta enmascarada (corrige un defecto de la etapa 6):** `retrieve()` aplica el `PiiMasker` del proyecto antes de extraer IDs y de llamar al embedder, la expansión, el reranker y el log. `qakb search` también (`queryMaskerFor`: todos los detectores, IDs protegidos). Test de regresión que falla sin el enmascarado.
- **Store:** `VectorStore.getDocument` (documento activo y sus fragmentos, solo del índice) en pgvector y en memoria; `PgVectorStore.fromUrl(url, { poolSize })`.
- **`@qakb/mcp-knowledge`** (SDK `@modelcontextprotocol/server` **2.4.0**, fijado):
  - `search_knowledge`, `get_document` y `project_summary`, con `readOnlyHint: true` y `openWorldHint: false`;
  - texto con nonce y citas + `structuredContent` validado por `outputSchema` (el texto de los fragmentos solo va en el bloque delimitado);
  - lista de proyectos permitidos con un error único (`Proyecto no disponible.`);
  - auditoría a stderr con la consulta enmascarada, su hash y la longitud de la original;
  - límite de concurrencia (cola FIFO) y timeout por herramienta; errores internos saneados;
  - modo degradado sin claves (léxica + ID), visible en `project_summary` y en «Búsqueda PARCIAL».
- **Entorno:** `McpEnvSchema` con `QAKB_MCP_PROJECTS` y `QAKB_DEFAULT_PROJECT` (en `.env.example`).
- **CLI:** `qakb mcp [--pool-size 5] [--max-concurrent 4] [--tool-timeout-ms 30000]`; un pool por servidor (todos los proyectos en la misma base); cierre limpio por fin de stdin, SIGINT y SIGTERM.
- **Tests:**
  - cliente oficial en memoria en **2025-11-25** y **2026-07-28**, snapshot de `tools/list`;
  - servidor compilado como proceso hijo contra Postgres real: `initialize` → `tools/list` → `search_knowledge`, stdout solo JSON-RPC, salida **0** al cerrar stdin (Windows);
  - el job de integración del CI ejecuta `pnpm build`.
- **Clientes:** `.mcp.json` con `node apps/cli/dist/main.js mcp` (sin `pnpm`/`npx`); runbook `docs/runbooks/mcp-team-knowledge.md` (inspector **2.15.0** y prueba en Claude Code).
- **Cifras:** **395** unitarios y **46** de integración en verde; cobertura combinada **98,08 %** (CI run `46496967744`).
- **Decisiones pedidas al humano** (todas respondidas el 2026-11-30):
  1. TC-45 fuera del top 10 con el embedder real: opción A (presupuesto `{ min, max }`).
  2. Dónde vive el código: servidor en `packages/mcp-knowledge`, adaptadores en `qakb mcp` — aprobado.
  3. Hash del log: sha256 de la consulta enmascarada + longitud de la original — aprobado.
  4. Variables `QAKB_MCP_PROJECTS`/`QAKB_DEFAULT_PROJECT` en el esquema y pool/concurrencia/timeout como opciones de `qakb mcp` — aprobado; el humano añadió las dos líneas a `.env.example`.
  5. Plan de la etapa — aprobado, con la petición de documentar estas decisiones al cerrar cada etapa.
- **Documentación:** ADR 0010, runbook, README, `CLAUDE.md` §7, `docs/architecture.md`, informe de cierre y guía de estudio.

## Pendiente

- Etapa 7: prueba manual del servidor desde Claude Code (la hace el humano; runbook §4).
- Transporte HTTP del servidor MCP (autenticación y control de origen); por ahora, solo stdio.

- Etapa 9: evaluación completa (recall@k, MRR, nDCG) con embedder real; reranker TEI local medido contra Voyage.

## Deuda técnica

- `typescript` fijado en **6.0.3**: typescript-eslint 8.74 solo soporta TS < 6.1. Se sube cuando typescript-eslint soporte TS ≥ 6.1 o 7.
- `minimumReleaseAgeExclude: eslint-config-prettier@10.1.9` en `pnpm-workspace.yaml`. La versión se publicó el **2026-11-27 08:39 UTC** (`npm view eslint-config-prettier time`). El repo no fija `minimumReleaseAge`, así que aplica el valor por defecto de pnpm 12, que **no está verificado**. Revisar el **2026-12-04**: quitar la excepción y comprobar que `pnpm install --frozen-lockfile` sigue funcionando.
- El workflow de CI no tiene lint de sintaxis propio (actionlint). Se valorará en la etapa 10 junto con las demás plantillas.
- Embeddings de OpenAI sin verificar (ADR 0004). Rerank de Voyage verificado (`rerank-2.5`, ADR 0009); `rerank-3` no documenta soporte de español.
- La primera ingesta tras la migración 0003 reprocesa (y vuelve a embeber) todos los documentos: `pipeline_version` vacía. Con Voyage tiene coste.
- Más de 2000 dimensiones (`halfvec`) pendiente de decidir en la etapa 5.
- PII: los nombres en texto libre sin etiqueta no se detectan (ADR 0005); candidato a un adaptador tipo Presidio.
- `TestCodeConnector` solo reconoce títulos literales; un `test(variable, …)` o una plantilla con interpolación se ignora.
- Tokens estimados sin verificar contra el tokenizador de Voyage (ADR 0006). Hay un test `live` que lo comprueba, pero solo se ejecuta con `VOYAGE_API_KEY`.
- Límites de peticiones por minuto de Voyage y OpenAI sin verificar (ADR 0007); `requestsPerMinute` no tiene valor por defecto.
- El prompt de contextualización repite el documento en cada chunk; prompt caching pendiente si se usa a escala.

- Una consulta SQL en curso no se cancela por timeout del servidor MCP: la respuesta llega a tiempo, pero la consulta ocupa una conexión del pool hasta terminar (ADR 0010).
- El cliente MCP necesita `pnpm build` antes de lanzar el servidor (`.mcp.json` apunta a `dist`).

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
| 6   | Recuperación híbrida y citas ✅              | 5                              | Calidad léxica con contenido mixto español/inglés; presupuesto por tipo  |
| 7   | Servidor MCP `team-knowledge` ✅             | 6                              | Cambios del SDK v2 y de la especificación 2026-07-28                     |
| 8   | App demo, Playwright y Test Agents           | 7                              | Herramienta joven; el healer no debe relajar aserciones                  |
| 9   | Evaluación continua                          | 6 (8 para los tests generados) | Tamaño del golden set; coste del embedder real                           |
| 10  | Trackers, CI, OTel                           | 5, 9                           | APIs y permisos externos; escritura solo como borrador                   |
| 11  | Multiproyecto y release 1.0                  | todas                          | Fugas entre proyectos; benchmark de 10K documentos                       |
